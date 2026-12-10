use super::*;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

fn unavailable_local_runner_model() -> AppIpcError {
    AppIpcError::new(
        "RUNNER_MODEL_UNAVAILABLE",
        "The selected local model is unavailable on this device",
    )
}

#[derive(Default)]
pub(super) struct LocalRunnerModels {
    models: Vec<Value>,
    by_id: BTreeMap<(String, String), (usize, uuid::Uuid)>,
}

impl LocalRunnerModels {
    fn config(&self, id: &Value, provider: &Value) -> Option<Value> {
        self.registration(id, provider)
            .map(|(config, _)| config.clone())
    }

    fn registration(&self, id: &Value, provider: &Value) -> Option<(&Value, uuid::Uuid)> {
        let key = (id.as_str()?.to_owned(), provider.as_str()?.to_owned());
        let &(position, generation) = self.by_id.get(&key)?;
        Some((&self.models[position]["modelConfig"], generation))
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn replace_local_runner_models(&self, payload: Value) -> Result<Value, AppIpcError> {
        let models = payload["models"]
            .as_array()
            .ok_or_else(|| AppIpcError::new("bad_request", "Local runner models are required"))?;
        let mut by_id = BTreeMap::new();
        for (position, model) in models.iter().enumerate() {
            let id = model["model_id"].as_str().unwrap_or_default();
            let provider = model["provider"].as_str().unwrap_or_default();
            if model["runtime"] != "codex"
                || !id.starts_with("local-model:")
                || !provider.starts_with("local-")
                || model["local_model_id"] != id
                || !model["modelConfig"].is_object()
                || model["modelConfig"]["model_provider"] != provider
                || by_id
                    .insert(
                        (id.to_owned(), provider.to_owned()),
                        (position, uuid::Uuid::nil()),
                    )
                    .is_some()
            {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Invalid local runner model identity",
                ));
            }
        }
        let mut models = models.clone();
        for model in &mut models {
            let local_model_id = model["model_id"].clone();
            let config = &mut model["modelConfig"];
            config["wework_local_model_id"] = local_model_id;
            if config["codex_catalog_model_id"].is_null() {
                config["codex_catalog_model_id"] = json!(config["model_id"]
                    .as_str()
                    .and_then(crate::server::codex_model_catalog::catalog_model_id_for_upstream)
                    .unwrap_or_else(|| "wework-gpt-6.1-sol".into()));
            }
        }
        let mut registry = self
            .local_runner_models
            .lock()
            .expect("local runner models lock");
        // A reload keeps the generation of each unchanged live registration.
        // Removed entries lose their generation even if later restored verbatim.
        for (key, (position, generation)) in &mut by_id {
            *generation = registry
                .by_id
                .get(key)
                .filter(|(previous, _)| {
                    registry.models[*previous]["modelConfig"] == models[*position]["modelConfig"]
                })
                .map_or_else(uuid::Uuid::new_v4, |(_, generation)| *generation);
        }
        *registry = LocalRunnerModels { models, by_id };
        Ok(json!({"updated":true}))
    }

    pub(super) fn local_runner_model_registration(
        &self,
        selection: &Value,
    ) -> Result<(Value, uuid::Uuid), AppIpcError> {
        if selection["runtime"] != "codex" || selection["source"] == "cloud" {
            return Err(unavailable_local_runner_model());
        }
        self.local_runner_models
            .lock()
            .expect("local runner models lock")
            .registration(&selection["model_id"], &selection["provider"])
            .map(|(config, generation)| (config.clone(), generation))
            .ok_or_else(unavailable_local_runner_model)
    }

    pub(super) fn check_local_runner_model_generation(
        &self,
        selection: &Value,
        generation: uuid::Uuid,
    ) -> Result<(), AppIpcError> {
        let registry = self
            .local_runner_models
            .lock()
            .expect("local runner models lock");
        let (_, current) = registry
            .registration(&selection["model_id"], &selection["provider"])
            .ok_or_else(unavailable_local_runner_model)?;
        if current != generation {
            return Err(AppIpcError::new(
                "configuration_changed",
                "The selected local evaluation model changed",
            ));
        }
        Ok(())
    }

    pub(super) async fn acp_runner_model_lookup(
        &self,
        lookup: Value,
    ) -> Result<super::acp_providers::model_index::ModelPage, AppIpcError> {
        tokio::task::spawn_blocking(move || {
            use super::acp_providers::model_index::{self, ModelPage};
            if lookup["default"] == true {
                return Ok(ModelPage {
                    models: model_index::default_model(lookup["provider"].as_str())?
                        .into_iter()
                        .collect(),
                    next_cursor: None,
                });
            }
            let name = lookup["name"]
                .as_str()
                .filter(|name| !name.is_empty())
                .ok_or_else(|| AppIpcError::new("bad_request", "Model name is required"))?;
            let provider = lookup["provider"].as_str();
            if lookup["paged"] == true {
                return model_index::search_page(name, provider, lookup["cursor"].as_str());
            }
            Ok(ModelPage {
                models: model_index::search(name, provider)?,
                next_cursor: None,
            })
        })
        .await
        .map_err(|_| {
            AppIpcError::new(
                "acp_provider_store_unavailable",
                "Could not read ACP models",
            )
        })?
    }

    pub(super) async fn built_in_runtime_models(&self, runtime: &str) -> Vec<Value> {
        let mut catalog = RunnerCatalog::default();
        match runtime {
            "codex" => self.add_codex_catalog(&mut catalog).await,
            "claude_code" => add_claude_catalog(&mut catalog),
            _ => {}
        }
        catalog.models
    }

    pub(super) async fn runner_catalog(&self) -> Result<Value, AppIpcError> {
        self.runner_catalog_snapshot(true).await
    }

    pub(super) async fn runner_catalog_available_runtimes(&self) -> Value {
        let instances = self.local_runner_installation_descriptors();
        let mut runtimes: BTreeSet<_> = instances
            .iter()
            .filter(|instance| instance["available"] == true)
            .filter_map(|instance| instance["runtime"].as_str())
            .collect();
        let mut errors = Vec::new();
        match tokio::task::spawn_blocking(super::acp_providers::has_configured_provider).await {
            Ok(Ok(true)) => {
                runtimes.insert("acp");
            }
            Ok(Ok(false)) => {}
            _ => errors.push("acp_provider_store_unavailable"),
        }
        json!({"runtimes": runtimes, "errors": errors})
    }

    pub(super) async fn runner_catalog_inventory(&self) -> Result<Value, AppIpcError> {
        let mut provider_instances = self.local_runner_installation_descriptors();
        let mut errors = Vec::new();
        match tokio::task::spawn_blocking(|| super::acp_providers::read_catalog(false, false)).await
        {
            Ok(Ok((instances, _))) => provider_instances.extend(instances),
            _ => errors.push("acp_provider_store_unavailable"),
        }
        let runtimes: BTreeSet<_> = provider_instances
            .iter()
            .filter(|instance| instance["available"] == true)
            .filter_map(|instance| instance["runtime"].as_str())
            .collect();
        Ok(json!({
            "models": [], "runtimes": runtimes,
            "errors": errors, "provider_instances": provider_instances,
        }))
    }

    pub(super) async fn runner_catalog_snapshot(
        &self,
        include_codex: bool,
    ) -> Result<Value, AppIpcError> {
        let mut catalog = if include_codex {
            self.built_in_runner_catalog().await
        } else {
            let mut catalog = RunnerCatalog::default();
            add_claude_catalog(&mut catalog);
            catalog
        };
        let mut provider_instances = catalog.instance_descriptors();
        match super::acp_providers::read_catalog(false, true) {
            Ok((instances, models)) => {
                if instances
                    .iter()
                    .any(|instance| instance["available"] == true)
                {
                    catalog.runtimes.push("acp");
                }
                provider_instances.extend(instances);
                catalog.models.extend(models);
            }
            Err(_) => catalog.errors.push("acp_provider_store_unavailable"),
        }
        Ok(json!({
            "models": catalog.models, "runtimes": catalog.runtimes,
            "errors": catalog.errors, "provider_instances": provider_instances,
        }))
    }

    pub(super) fn local_runner_installation_descriptors(&self) -> Vec<Value> {
        let codex = std::path::Path::new(self.codex_app_server.binary()).is_file();
        let claude =
            std::path::Path::new(&wegent_runtime_config::executables::resolve_claude_binary())
                .is_file();
        vec![
            instance_descriptor("codex", "Codex", codex),
            instance_descriptor("claude_code", "Claude Code", claude),
        ]
    }

    async fn built_in_runner_catalog(&self) -> RunnerCatalog {
        let mut catalog = RunnerCatalog::default();
        self.add_codex_catalog(&mut catalog).await;
        add_claude_catalog(&mut catalog);
        catalog
    }

    async fn add_codex_catalog(&self, catalog: &mut RunnerCatalog) {
        let mut models = Vec::new();
        let RunnerCatalog {
            runtimes, errors, ..
        } = catalog;
        if !self.codex_app_server.binary_available().await {
            catalog.codex_missing = true;
            return;
        }
        match self
            .list_codex_models(json!({"includeHidden": false}))
            .await
        {
            Ok(catalog) => {
                runtimes.push("codex");
                for model in catalog
                    .get("data")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let Some(id) = model
                        .get("model")
                        .or_else(|| model.get("id"))
                        .and_then(Value::as_str)
                    else {
                        continue;
                    };
                    let Some(provider) = model.get("providerId").and_then(Value::as_str) else {
                        continue;
                    };
                    if model.get("hidden").and_then(Value::as_bool) == Some(true) {
                        continue;
                    }
                    let mut entry = json!({
                        "runtime": "codex", "provider": provider, "model_id": id,
                        "local_model_id": id,
                        "label": model.get("displayName").and_then(Value::as_str).unwrap_or(id),
                        "account_label": model.get("providerName").and_then(Value::as_str).unwrap_or(provider),
                        "is_default": model.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
                    });
                    if let Some(effort) =
                        model.get("defaultReasoningEffort").and_then(Value::as_str)
                    {
                        entry["default_reasoning_effort"] = json!(effort);
                    }
                    if let Some(efforts) = model
                        .get("supportedReasoningEfforts")
                        .and_then(Value::as_array)
                    {
                        entry["supported_reasoning_efforts"] = json!(efforts
                            .iter()
                            .filter_map(|effort| {
                                effort
                                    .as_str()
                                    .or_else(|| effort["reasoningEffort"].as_str())
                            })
                            .collect::<Vec<_>>());
                    }
                    models.push(entry);
                }
            }
            Err(_) => {
                errors.push("codex_catalog_unavailable");
                // Installed harnesses can serve cloud models without a native account.
                if std::path::Path::new(self.codex_app_server.binary()).is_file() {
                    runtimes.push("codex");
                }
            }
        }
        let local_models = self.public_local_runner_models();
        let local_keys: std::collections::HashSet<_> =
            local_models.iter().map(runner_model_identity).collect();
        models.retain(|model| !local_keys.contains(&runner_model_identity(model)));
        models.extend(local_models);
        if !models.is_empty() && !runtimes.contains(&"codex") {
            runtimes.push("codex");
        }
        for model in &mut models {
            model["provider_instance_id"] = json!("codex");
        }
        catalog.models.extend(models);
    }

    fn public_local_runner_models(&self) -> Vec<Value> {
        self.local_runner_models
            .lock()
            .expect("local runner models lock")
            .models
            .iter()
            .map(|model| {
                let mut public = json!({"runtime":model["runtime"],"provider":model["provider"],
                "model_id":model["model_id"],"local_model_id":model["local_model_id"],
                "label":model["label"],"account_label":model["account_label"],"is_default":false});
                for key in ["default_reasoning_effort", "supported_reasoning_efforts"] {
                    if let Some(value) = model.get(key) {
                        public[key] = value.clone();
                    }
                }
                public
            })
            .collect()
    }

    pub(super) fn materialize_local_runner_models(
        &self,
        payload: &mut Value,
    ) -> Result<(), AppIpcError> {
        if let Some(model) = payload.pointer("/runnerRouting/model") {
            if model["runtime"] == "codex"
                && model["source"] != "cloud"
                && model["model_id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("local-model:"))
            {
                let config = self
                    .local_runner_models
                    .lock()
                    .expect("local runner models lock")
                    .config(&model["model_id"], &model["provider"])
                    .ok_or_else(|| {
                        AppIpcError::new(
                            "RUNNER_MODEL_UNAVAILABLE",
                            "The selected local model is unavailable on this device",
                        )
                    })?;
                payload["modelConfig"] =
                    with_request_model_options(&config, &payload["modelConfig"]);
                for key in ["executionRequest", "execution_request"] {
                    if let Some(request) = payload.get_mut(key).filter(|value| value.is_object()) {
                        request["model_config"] =
                            with_request_model_options(&config, &request["model_config"]);
                    }
                }
            }
        }
        if let Some(profiles) = payload["memberRuntimeProfiles"].as_array_mut() {
            for profile in profiles {
                self.materialize_local_runner_models(&mut profile["runtimePayload"])?;
                if let Some(variants) = profile["modelRuntimeProfiles"].as_array_mut() {
                    for variant in variants {
                        self.materialize_local_runner_models(&mut variant["runtimePayload"])?;
                    }
                }
            }
        }
        Ok(())
    }

    pub(super) fn resolve_local_model_reference(
        &self,
        request: &mut ExecutionRequest,
        local_task_id: &str,
    ) -> Result<(), AppIpcError> {
        if self.resolve_submitted_interface(request, local_task_id)? {
            return Ok(());
        }
        let config = &request.model_config;
        let identity = config
            .get("wework_local_model_id")
            .unwrap_or(&config["model_id"]);
        let saved_selection = (config["wework_model_kind"] == "model-interface")
            .then(|| self.store.get_task(local_task_id))
            .flatten()
            .map(|link| link.runtime_handle["modelSelection"].clone())
            .filter(|selection| {
                selection["modelType"] == "runtime"
                    && selection["options"]["runnerModelProvider"] == config["model_provider"]
            });
        let identity = saved_selection
            .as_ref()
            .map(|selection| &selection["modelName"])
            .filter(|_| {
                !identity
                    .as_str()
                    .is_some_and(|id| id.starts_with("local-model:"))
            })
            .unwrap_or(identity);
        if !identity
            .as_str()
            .is_some_and(|id| id.starts_with("local-model:"))
        {
            if config["wework_model_kind"] == "model-interface" {
                return Err(AppIpcError::new(
                    "RUNNER_MODEL_UNAVAILABLE",
                    "The saved local model reference is missing; select the model again",
                ));
            }
            return Ok(());
        }
        let resolved = self
            .local_runner_models
            .lock()
            .expect("local runner models lock")
            .config(identity, &config["model_provider"])
            .ok_or_else(|| {
                AppIpcError::new(
                    "RUNNER_MODEL_UNAVAILABLE",
                    "The selected local model is unavailable on this device",
                )
            })?;
        request.model_config = with_request_model_options(&resolved, &request.model_config);
        Ok(())
    }
}

#[derive(Default)]
struct RunnerCatalog {
    models: Vec<Value>,
    runtimes: Vec<&'static str>,
    errors: Vec<&'static str>,
    codex_missing: bool,
}

pub(super) fn backend_capability_report(mut catalog: Value) -> Value {
    const REPORT_FIELDS: &[&str] = &["errors", "runtimes", "models"];
    const MODEL_FIELDS: &[&str] = &[
        "runtime",
        "provider",
        "model_id",
        "source",
        "cloud_model",
        "label",
        "local_model_id",
        "account_label",
        "is_default",
        "default_reasoning_effort",
        "supported_reasoning_efforts",
    ];
    if let Some(report) = catalog.as_object_mut() {
        report.retain(|key, _| REPORT_FIELDS.contains(&key.as_str()));
    }
    if let Some(models) = catalog.get_mut("models").and_then(Value::as_array_mut) {
        for model in models.iter_mut().filter_map(Value::as_object_mut) {
            model.retain(|key, _| MODEL_FIELDS.contains(&key.as_str()));
        }
    }
    catalog
}

impl RunnerCatalog {
    fn instance_descriptors(&self) -> Vec<Value> {
        let mut codex = self.descriptor("codex", "Codex");
        if self.codex_missing {
            codex["error"] = json!("not_installed");
        } else if self.errors.contains(&"codex_catalog_unavailable") {
            codex["error"] = json!("codex_catalog_unavailable");
        }
        vec![codex, self.descriptor("claude_code", "Claude Code")]
    }

    fn descriptor(&self, runtime: &str, label: &str) -> Value {
        instance_descriptor(runtime, label, self.runtimes.contains(&runtime))
    }
}

fn instance_descriptor(runtime: &str, label: &str, available: bool) -> Value {
    json!({
        "id": runtime, "kind": runtime, "runtime": runtime,
        "label": label, "available": available,
    })
}

fn runner_model_identity(model: &Value) -> (Option<&str>, Option<&str>) {
    (model["provider"].as_str(), model["model_id"].as_str())
}

fn add_claude_catalog(catalog: &mut RunnerCatalog) {
    let RunnerCatalog {
        models,
        runtimes,
        errors,
        ..
    } = catalog;
    // Installed harnesses can serve cloud models without a native account.
    if !std::path::Path::new(&wegent_runtime_config::executables::resolve_claude_binary()).is_file()
    {
        return;
    }
    runtimes.push("claude_code");
    let path = std::env::var_os("WEGENT_CLAUDE_HOME")
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".claude"))
        .join("settings.json");
    match fs::read_to_string(&path) {
        Ok(contents) => match serde_json::from_str::<Value>(&contents) {
            Ok(settings) => match claude_runner_models(&settings) {
                Ok(mut claude_models) => {
                    if !runtimes.contains(&"claude_code") {
                        runtimes.push("claude_code");
                    }
                    for model in &mut claude_models {
                        model["provider_instance_id"] = json!("claude_code");
                    }
                    models.extend(claude_models);
                }
                Err(_) => errors.push("claude_catalog_invalid"),
            },
            Err(_) => errors.push("claude_catalog_invalid"),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => errors.push("claude_catalog_unreadable"),
    }
}

fn with_request_model_options(authoritative: &Value, requested: &Value) -> Value {
    let mut config = authoritative.clone();
    // Credentials, endpoints and model identity remain device-owned. Per-turn
    // reasoning and service tier are validated by the runtime before execution.
    for key in ["reasoning", "service_tier"] {
        if let Some(value) = requested.get(key).filter(|value| !value.is_null()) {
            config[key] = value.clone();
        }
    }
    config
}

fn claude_runner_models(settings: &Value) -> Result<Vec<Value>, AppIpcError> {
    let env = settings.get("env").unwrap_or(&Value::Null);
    let explicit_provider = env
        .get("WEGENT_CLAUDE_PROVIDER_ID")
        .and_then(Value::as_str)
        .filter(|provider| !provider.trim().is_empty());
    let provider = match explicit_provider {
        Some(provider) => provider.to_owned(),
        None => claude_endpoint_provider(env)?,
    };
    let account_label = explicit_provider.unwrap_or(if provider == "anthropic" {
        "anthropic"
    } else {
        "Claude"
    });
    let default = settings
        .get("model")
        .or_else(|| env.get("ANTHROPIC_MODEL"))
        .and_then(Value::as_str);
    let mut ids = std::collections::BTreeSet::new();
    if let Some(id) = default {
        ids.insert(id);
    }
    for key in [
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
    ] {
        if let Some(id) = env.get(key).and_then(Value::as_str) {
            ids.insert(id);
        }
    }
    Ok(ids
        .into_iter()
        .filter(|id| !id.is_empty())
        .map(|id| {
            json!({
                "runtime": "claude_code", "provider": provider, "model_id": id,
                "local_model_id": id, "label": id, "account_label": account_label,
                "is_default": default == Some(id),
            })
        })
        .collect())
}

fn claude_endpoint_provider(env: &Value) -> Result<String, AppIpcError> {
    let Some(endpoint) = env
        .get("ANTHROPIC_BASE_URL")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|endpoint| !endpoint.is_empty())
    else {
        return Ok("anthropic".to_owned());
    };
    let invalid_endpoint =
        || AppIpcError::new("claude_catalog_invalid", "Invalid Claude service URL");
    let mut url = url::Url::parse(endpoint).map_err(|_| invalid_endpoint())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(invalid_endpoint());
    }
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    url.set_fragment(None);
    url.set_username("").map_err(|_| invalid_endpoint())?;
    url.set_password(None).map_err(|_| invalid_endpoint())?;
    let endpoint = url.as_str();
    if endpoint == "https://api.anthropic.com/" {
        return Ok("anthropic".to_owned());
    }
    // Keep endpoint details out of the reported model identity and account label.
    Ok(format!("claude:{:x}", Sha256::digest(endpoint.as_bytes())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backend_capability_report_keeps_acp_model_identity_without_installation_config() {
        let report = backend_capability_report(json!({
            "errors": [], "runtimes": ["acp"],
            "provider_instances": [{"id": "antigravity", "executable": "/private/bin"}],
            "models": [{
                "runtime": "acp", "provider": "antigravity", "model_id": "example",
                "provider_instance_id": "antigravity", "model_family": {"id": "example"},
                "supported_permission_modes": ["full-access"], "args": ["private"]
            }]
        }));
        assert_eq!(
            report,
            json!({
                "errors": [], "runtimes": ["acp"],
                "models": [{"runtime": "acp", "provider": "antigravity", "model_id": "example"}]
            })
        );
    }

    #[test]
    fn public_local_catalog_preserves_reasoning_metadata_without_secrets() {
        let handler = RuntimeWorkRpcHandler::new("device", "unused");
        let mut model = local_model("private-key");
        model["default_reasoning_effort"] = json!("high");
        model["supported_reasoning_efforts"] = json!(["low", "high", "xhigh"]);
        handler
            .replace_local_runner_models(json!({"models":[model]}))
            .unwrap();
        let catalog = handler.public_local_runner_models();
        assert_eq!(catalog[0]["default_reasoning_effort"], "high");
        assert_eq!(
            catalog[0]["supported_reasoning_efforts"],
            json!(["low", "high", "xhigh"])
        );
        assert!(catalog[0].get("modelConfig").is_none());
        assert!(!catalog[0].to_string().contains("private-key"));
    }

    fn local_model(secret: &str) -> Value {
        json!({"runtime":"codex","provider":"local-company","model_id":"local-model:company",
            "local_model_id":"local-model:company","label":"Company","account_label":"Company","is_default":false,
            "modelConfig":{"model_id":"upstream","wework_model_kind":"model-interface","model_provider":"local-company","api_key":secret,
                "responses_url":"https://model.example/v1/messages","upstream_api_format":"anthropic-messages",
                "codex_catalog_model_id":"wework-custom-company","runtime_config":{"codex":{"use_user_config":false}}}})
    }

    #[test]
    fn local_interface_preserves_per_turn_reasoning_without_accepting_configuration_overrides() {
        let handler = RuntimeWorkRpcHandler::new("device", "unused");
        let mut model = local_model("current-secret");
        model["modelConfig"]["reasoning"] = json!({"effort":"medium"});
        model["modelConfig"]["service_tier"] = json!("default");
        handler
            .replace_local_runner_models(json!({"models":[model]}))
            .unwrap();
        for (effort, speed) in [("low", "fast"), ("high", "flex")] {
            let mut request = ExecutionRequest {
                model_config: json!({"model_id":"local-model:company","model_provider":"local-company",
                    "reasoning":{"effort":effort,"summary":"concise"},
                    "api_key":"untrusted-secret","responses_url":"https://untrusted.example"}),
                ..Default::default()
            };
            super::super::creation::apply_creation_options(
                &mut request,
                &json!({"modelOptions":{"speed":speed}}),
            )
            .unwrap();
            handler
                .resolve_local_model_reference(&mut request, "work")
                .unwrap();
            assert_eq!(
                request.model_config["reasoning"],
                json!({"effort":effort,"summary":"concise"})
            );
            assert_eq!(request.model_config["api_key"], "current-secret");
            assert_eq!(request.model_config["service_tier"], speed);
            assert_eq!(
                request.model_config["responses_url"],
                "https://model.example/v1/messages"
            );
            assert_eq!(request.model_config["model_id"], "upstream");
        }
    }

    #[test]
    fn local_interface_restores_selected_model_credentials_after_restart() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("work.json");
        let mut original = RuntimeWorkRpcHandler::new("device", "unused");
        original.store = RuntimeWorkStore::new(path.clone());
        original
            .replace_local_runner_models(json!({"models":[local_model("old-secret")]}))
            .unwrap();
        let mut request = ExecutionRequest {
            task_id: "background-work".into(),
            model_config: json!({"model_id":"local-model:company","model_provider":"local-company"}),
            ..Default::default()
        };
        original
            .resolve_local_model_reference(&mut request, "background-work")
            .unwrap();
        let mut link = RuntimeTaskLink::new_pending(
            "background-work".into(),
            "workspace".into(),
            "Report".into(),
        );
        store_runtime_execution_request(&mut link.runtime_handle, &request);
        link.runtime_handle["modelSelection"] = json!({"modelName":"local-model:company","modelType":"runtime","options":{"runnerModelProvider":"local-company"}});
        original.store.upsert_task(link);
        let persisted = fs::read_to_string(&path).unwrap();
        assert!(!persisted.contains("old-secret"));
        let mut restored = RuntimeWorkRpcHandler::new("device", "unused");
        restored.store = RuntimeWorkStore::new(path);
        restored
            .replace_local_runner_models(json!({"models":[local_model("rotated-secret")]}))
            .unwrap();
        let saved = restored.store.get_task("background-work").unwrap();
        let mut resumed: ExecutionRequest =
            serde_json::from_value(saved.runtime_handle["executionRequest"].clone()).unwrap();
        resumed.task_id = "background-work".into();
        restored
            .resolve_local_model_reference(&mut resumed, "background-work")
            .unwrap();
        assert_eq!(resumed.model_config["api_key"], "rotated-secret");
        assert_eq!(resumed.model_config["model_provider"], "local-company");
        assert_eq!(resumed.model_config["model_id"], "upstream");
        // Existing saved tasks identify their model through the persisted selection.
        resumed
            .model_config
            .as_object_mut()
            .unwrap()
            .remove("wework_local_model_id");
        resumed
            .model_config
            .as_object_mut()
            .unwrap()
            .remove("api_key");
        resumed.task_id.clear();
        assert_eq!(
            restored
                .resolve_local_model_reference(&mut resumed, "unrelated-work")
                .unwrap_err()
                .code,
            "RUNNER_MODEL_UNAVAILABLE"
        );
        restored
            .resolve_local_model_reference(&mut resumed, "background-work")
            .unwrap();
        assert_eq!(resumed.model_config["api_key"], "rotated-secret");
        restored
            .replace_local_runner_models(json!({"models":[]}))
            .unwrap();
        assert_eq!(
            restored
                .resolve_local_model_reference(&mut resumed, "background-work")
                .unwrap_err()
                .code,
            "RUNNER_MODEL_UNAVAILABLE"
        );
    }

    #[test]
    fn local_interface_replacement_rejects_duplicates_and_foreign_provider_without_changing_state()
    {
        let handler = RuntimeWorkRpcHandler::new("device", "unused");
        let model = local_model("private");
        handler
            .replace_local_runner_models(json!({"models":[model]}))
            .unwrap();
        assert!(handler
            .replace_local_runner_models(json!({"models":[model,model]}))
            .is_err());
        let mut wrong = model.clone();
        wrong["provider"] = json!("openai");
        assert!(handler
            .replace_local_runner_models(json!({"models":[wrong]}))
            .is_err());
        assert_eq!(handler.public_local_runner_models().len(), 1);
        let mut followup = ExecutionRequest {
            model_config: json!({"model_id":"local-model:company","model_provider":"local-other"}),
            ..Default::default()
        };
        assert_eq!(
            handler
                .resolve_local_model_reference(&mut followup, "background-work")
                .unwrap_err()
                .code,
            "RUNNER_MODEL_UNAVAILABLE"
        );
    }

    #[test]
    fn claude_catalog_exposes_only_model_metadata() {
        let models = claude_runner_models(&json!({"model": "model-a", "env": {
            "ANTHROPIC_AUTH_TOKEN": "private-token", "ANTHROPIC_DEFAULT_SONNET_MODEL": "model-b"
        }}))
        .unwrap();
        assert_eq!(models.len(), 2);
        assert!(!serde_json::to_string(&models)
            .unwrap()
            .contains("private-token"));
        assert_eq!(models[0]["is_default"], true);
    }

    #[test]
    fn claude_provider_identity_normalizes_equivalent_endpoints() {
        let expected = claude_endpoint_provider(&json!({
            "ANTHROPIC_BASE_URL": "https://gateway.example/claude"
        }))
        .unwrap();
        for endpoint in [
            "https://GATEWAY.EXAMPLE:443/claude",
            "https://gateway.example/claude/",
            " https://gateway.example/claude#fragment ",
        ] {
            assert_eq!(
                claude_endpoint_provider(&json!({"ANTHROPIC_BASE_URL": endpoint})).unwrap(),
                expected
            );
        }
        for endpoint in [
            "http://gateway.example/claude",
            "https://other.example/claude",
            "https://gateway.example:8443/claude",
            "https://gateway.example/other",
            "https://gateway.example/Claude",
            "https://gateway.example/claude?route=other",
        ] {
            assert_ne!(
                claude_endpoint_provider(&json!({"ANTHROPIC_BASE_URL": endpoint})).unwrap(),
                expected
            );
        }
    }

    #[test]
    fn claude_provider_identity_preserves_query_path_separators() {
        let provider =
            |endpoint| claude_endpoint_provider(&json!({"ANTHROPIC_BASE_URL": endpoint})).unwrap();
        assert_ne!(
            provider("https://gateway.example/claude?route=tenant"),
            provider("https://gateway.example/claude?route=tenant/")
        );
    }

    #[test]
    fn claude_provider_identity_excludes_url_credentials() {
        let provider =
            |endpoint| claude_endpoint_provider(&json!({"ANTHROPIC_BASE_URL": endpoint})).unwrap();
        let expected = provider("https://gateway.example/claude?route=tenant");
        for endpoint in [
            "https://user:first-password@gateway.example/claude?route=tenant",
            "https://user:rotated-password@gateway.example/claude?route=tenant",
            "https://other-user@gateway.example/claude?route=tenant",
        ] {
            assert_eq!(provider(endpoint), expected);
        }
    }

    #[test]
    fn claude_official_service_keeps_its_provider_identity() {
        for env in [
            json!({}),
            json!({"ANTHROPIC_BASE_URL": ""}),
            json!({"ANTHROPIC_BASE_URL": "https://API.ANTHROPIC.COM:443/"}),
            json!({"ANTHROPIC_BASE_URL": "https://user:password@api.anthropic.com/"}),
        ] {
            let models = claude_runner_models(&json!({"model": "model-a", "env": env})).unwrap();
            assert_eq!(models[0]["provider"], "anthropic");
        }
    }

    #[test]
    fn claude_catalog_preserves_an_explicit_provider_identity() {
        let models = claude_runner_models(&json!({"model": "model-a", "env": {
            "ANTHROPIC_BASE_URL": "https://gateway.example",
            "WEGENT_CLAUDE_PROVIDER_ID": "company-gateway"
        }}))
        .unwrap();
        assert_eq!(models[0]["provider"], "company-gateway");
        assert_eq!(models[0]["account_label"], "company-gateway");
    }

    #[test]
    fn claude_catalog_derives_an_identity_for_an_empty_provider_id() {
        for provider in ["", "   "] {
            let models = claude_runner_models(&json!({"model": "model-a", "env": {
                "ANTHROPIC_BASE_URL": "https://gateway.example",
                "WEGENT_CLAUDE_PROVIDER_ID": provider
            }}))
            .unwrap();
            assert!(models[0]["provider"]
                .as_str()
                .unwrap()
                .starts_with("claude:"));
        }
    }

    #[test]
    fn claude_catalog_still_rejects_invalid_service_urls() {
        for endpoint in [
            "invalid-url",
            "file:///tmp/claude",
            "mailto:private@example.com",
        ] {
            let error = claude_runner_models(&json!({"model": "model-a", "env": {
                "ANTHROPIC_BASE_URL": endpoint
            }}))
            .unwrap_err();
            assert_eq!(error.code, "claude_catalog_invalid");
            assert!(!error.message.contains(endpoint));
        }
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Isolate CODEX_BINARY_PATH lookup.
    async fn runner_catalog_includes_codex_runtime_when_binary_exists_even_if_model_list_fails() {
        let _lock = crate::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        let codex_home = dir.path().join("codex");
        let _codex_home =
            crate::test_env::ScalarEnv::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
        let failing_codex = dir.path().join("codex-bin");
        fs::write(&failing_codex, "#!/bin/sh\nexit 1\n").unwrap();
        let _codex_path =
            crate::test_env::ScalarEnv::set("CODEX_BINARY_PATH", failing_codex.to_str().unwrap());
        let _claude_home = crate::test_env::ScalarEnv::set(
            "WEGENT_CLAUDE_HOME",
            dir.path().join("claude").to_str().unwrap(),
        );
        let _claude_path = crate::test_env::ScalarEnv::set(
            "CLAUDE_BINARY_PATH",
            dir.path().join("missing-claude").to_str().unwrap(),
        );
        let _executor_home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", dir.path().to_str().unwrap());
        let handler = RuntimeWorkRpcHandler::new("cloud-device", failing_codex.to_str().unwrap());
        let inventory = handler.runner_catalog_inventory().await.unwrap();
        assert_eq!(inventory["runtimes"], json!(["codex"]));
        assert_eq!(inventory["models"], json!([]));
        assert_eq!(inventory["errors"], json!([]));
        assert!(!codex_home.exists());
        let catalog = handler.runner_catalog().await.unwrap();
        assert!(catalog["errors"]
            .as_array()
            .unwrap()
            .contains(&json!("codex_catalog_unavailable")));
        assert!(catalog["runtimes"]
            .as_array()
            .unwrap()
            .contains(&json!("codex")));

        let missing_home = dir.path().join("missing-codex-home");
        let _missing_home =
            crate::test_env::ScalarEnv::set("WEGENT_CODEX_HOME", missing_home.to_str().unwrap());
        let missing_codex = dir.path().join("missing-codex");
        let _missing_path =
            crate::test_env::ScalarEnv::set("CODEX_BINARY_PATH", missing_codex.to_str().unwrap());
        let missing_handler =
            RuntimeWorkRpcHandler::new("cloud-device", missing_codex.to_str().unwrap());
        let missing_catalog = missing_handler.runner_catalog().await.unwrap();
        assert!(!missing_catalog["runtimes"]
            .as_array()
            .unwrap()
            .contains(&json!("codex")));
        assert_eq!(
            missing_catalog["provider_instances"][0]["error"],
            "not_installed"
        );
        assert!(!missing_catalog["errors"]
            .as_array()
            .unwrap()
            .contains(&json!("codex_catalog_unavailable")));
        assert!(!missing_home.exists());
    }
}
