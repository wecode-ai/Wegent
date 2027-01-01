use super::*;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
#[path = "providers/acp/catalog.rs"]
mod acp_catalog;
#[path = "providers/claude/catalog.rs"]
mod claude_catalog;
#[path = "providers/codex/catalog.rs"]
mod codex_catalog;

use claude_catalog::add_claude_catalog;
use wegent_runtime_config::executables::{
    configured_claude_binary, Harness, ACP_PRESETS, CLAUDE, CODEX,
};

fn installed_claude_binary() -> Option<std::path::PathBuf> {
    CLAUDE.find(&configured_claude_binary())
}

fn native_installations(
    client: &crate::agents::CodexAppServerClient,
) -> [(Harness, &'static str, Option<std::path::PathBuf>); 2] {
    [
        (CODEX, "Codex", client.installed_binary()),
        (CLAUDE, "Claude Code", installed_claude_binary()),
    ]
}

fn installation_error(_: tokio::task::JoinError) -> AppIpcError {
    AppIpcError::new(
        "installation_check_failed",
        "Could not check installed tools",
    )
}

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
    codex_by_local_id: BTreeMap<String, (usize, uuid::Uuid)>,
    default_interface: Option<usize>,
    acp_by_id: BTreeMap<String, usize>,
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

    fn registration_by_local_id(&self, local_model_id: &str) -> Option<(&Value, uuid::Uuid)> {
        let &(position, generation) = self.codex_by_local_id.get(local_model_id)?;
        Some((&self.models[position]["modelConfig"], generation))
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn default_local_interface(&self) -> Result<Value, AppIpcError> {
        let registry = self
            .local_runner_models
            .lock()
            .expect("local runner models lock");
        let position = registry
            .default_interface
            .ok_or_else(unavailable_local_runner_model)?;
        let model = &registry.models[position];
        Ok(json!({"runtime":"codex","model_id":model["model_id"],"provider":model["provider"]}))
    }

    pub(super) fn default_local_interface_config(&self) -> Option<Value> {
        let registry = self
            .local_runner_models
            .lock()
            .expect("local runner models lock");
        let position = registry.default_interface?;
        Some(registry.models[position]["modelConfig"].clone())
    }

    pub(super) fn local_runner_model_registration_by_id(
        &self,
        local_model_id: &str,
    ) -> Result<(Value, uuid::Uuid), AppIpcError> {
        self.local_runner_models
            .lock()
            .expect("local runner models lock")
            .registration_by_local_id(local_model_id)
            .map(|(config, generation)| (config.clone(), generation))
            .ok_or_else(unavailable_local_runner_model)
    }

    pub(super) fn check_local_runner_model_generation_by_id(
        &self,
        local_model_id: &str,
        generation: uuid::Uuid,
    ) -> Result<(), AppIpcError> {
        let registry = self
            .local_runner_models
            .lock()
            .expect("local runner models lock");
        let (_, current) = registry
            .registration_by_local_id(local_model_id)
            .ok_or_else(unavailable_local_runner_model)?;
        if current != generation {
            return Err(AppIpcError::new(
                "configuration_changed",
                "The selected local evaluation model changed",
            ));
        }
        Ok(())
    }

    pub(super) fn replace_local_runner_models(&self, payload: Value) -> Result<Value, AppIpcError> {
        let models = payload["models"]
            .as_array()
            .ok_or_else(|| AppIpcError::new("bad_request", "Local runner models are required"))?;
        let mut by_id = BTreeMap::new();
        let mut acp_by_id = BTreeMap::new();
        let mut defaults = Vec::new();
        for (position, model) in models.iter().enumerate() {
            let id = model["model_id"].as_str().unwrap_or_default();
            let provider = model["provider"].as_str().unwrap_or_default();
            if !id.starts_with("local-model:")
                || !provider.starts_with("local-")
                || model["local_model_id"] != id
                || !model["modelConfig"].is_object()
                || model["modelConfig"]["model_provider"] != provider
                || match model["runtime"].as_str() {
                    Some("codex") => {
                        if model["is_default"] == true && defaults.len() < 2 {
                            defaults.push(position);
                        }
                        by_id
                            .insert(
                                (id.to_owned(), provider.to_owned()),
                                (position, uuid::Uuid::nil()),
                            )
                            .is_some()
                    }
                    Some("acp") => {
                        model["modelConfig"]["upstream_api_format"] != "openai-chat-completions"
                            || acp_by_id.insert(id.to_owned(), position).is_some()
                    }
                    _ => true,
                }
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
        let mut codex_by_local_id = BTreeMap::new();
        for ((local_id, _), &(position, generation)) in &by_id {
            codex_by_local_id.insert(local_id.clone(), (position, generation));
        }
        // Index a unique default when models change, never choose by catalog order.
        let default_interface = match defaults.as_slice() {
            [position] => Some(*position),
            [] if by_id.len() == 1 => by_id.values().next().map(|(position, _)| *position),
            _ => None,
        };
        *registry = LocalRunnerModels {
            models,
            by_id,
            codex_by_local_id,
            default_interface,
            acp_by_id,
        };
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

    pub(super) async fn built_in_runtime_models(&self, runtime: &str) -> Vec<Value> {
        let mut catalog = RunnerCatalog::default();
        match runtime {
            "codex" => self.add_codex_catalog(&mut catalog).await,
            "claude_code" => add_claude_catalog(&mut catalog).await,
            _ => {}
        }
        catalog.models
    }

    pub(super) async fn runner_catalog(&self) -> Result<Value, AppIpcError> {
        self.runner_catalog_snapshot(true).await
    }

    pub(super) async fn runner_catalog_available_runtimes(&self) -> Result<Value, AppIpcError> {
        let (instances, acp) = self
            .read_runner_inventory(false, super::providers::has_configured_acp_provider)
            .await?;
        let mut runtimes: BTreeSet<_> = instances
            .iter()
            .filter(|instance| instance["available"] == true)
            .filter_map(|instance| instance["runtime"].as_str())
            .collect();
        let mut errors = Vec::new();
        match acp {
            Ok(true) => {
                runtimes.insert("acp");
            }
            Ok(false) => {}
            _ => errors.push("acp_provider_store_unavailable"),
        }
        Ok(json!({"runtimes": runtimes, "errors": errors}))
    }

    // A picker reopen must not enumerate saved providers, read models or change billing.
    pub(super) async fn runner_installations(&self) -> Result<Value, AppIpcError> {
        let client = self.codex_app_server.clone();
        tokio::task::spawn_blocking(move || {
            let mut installations = json!({});
            for (harness, _, path) in native_installations(&client) {
                installations[harness.id] = json!(path.is_some());
            }
            for preset in ACP_PRESETS.iter() {
                installations[preset.id] = json!(preset.harness().find(preset.command).is_some());
            }
            let mut errors = Vec::new();
            if super::acp_providers::add_managed_installation(&mut installations).is_err() {
                errors.push("acp_provider_store_unavailable");
            }
            json!({"models": [], "installations": installations, "errors": errors})
        })
        .await
        .map_err(installation_error)
    }

    pub(super) async fn runner_catalog_inventory(&self) -> Result<Value, AppIpcError> {
        let (mut provider_instances, acp) = self
            .read_runner_inventory(false, super::acp_providers::picker_inventory)
            .await?;
        let mut errors = Vec::new();
        match acp {
            Ok(instances) => provider_instances.extend(instances),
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
            add_claude_catalog(&mut catalog).await;
            catalog
        };
        let mut provider_instances = catalog.instance_descriptors();
        match tokio::task::spawn_blocking(|| super::providers::acp_catalog(false, true)).await {
            Ok(Ok((instances, models))) => {
                if instances
                    .iter()
                    .any(|instance| instance["available"] == true)
                {
                    catalog.runtimes.push("acp");
                }
                provider_instances.extend(instances);
                catalog.models.extend(models);
            }
            Ok(Err(_)) | Err(_) => catalog.errors.push("acp_provider_store_unavailable"),
        }
        // Shutdown may interrupt discovery after an earlier catalog was published.
        // Preserve the persisted catalog instead of returning an incomplete snapshot.
        if self.codex_app_server.executor_shutdown_requested() {
            return Err(AppIpcError::new(
                "executor_shutdown",
                crate::agents::CODEX_APP_SERVER_EXECUTOR_SHUTDOWN,
            ));
        }
        Ok(json!({
            "models": catalog.models, "runtimes": catalog.runtimes,
            "errors": catalog.errors, "provider_instances": provider_instances,
        }))
    }

    pub(super) async fn read_runner_inventory<T: Send + 'static>(
        &self,
        include_config: bool,
        read_acp: impl FnOnce() -> T + Send + 'static,
    ) -> Result<(Vec<Value>, T), AppIpcError> {
        let client = self.codex_app_server.clone();
        tokio::task::spawn_blocking(move || {
            let instances = native_installations(&client)
                .into_iter()
                .map(|(harness, label, path)| {
                    let mut descriptor = instance_descriptor(harness.id, label, path.is_some());
                    if include_config {
                        descriptor["installed"] = json!(path.is_some());
                        descriptor["executable"] = json!(path);
                    }
                    descriptor
                })
                .collect();
            (instances, read_acp())
        })
        .await
        .map_err(installation_error)
    }

    async fn built_in_runner_catalog(&self) -> RunnerCatalog {
        let mut catalog = RunnerCatalog::default();
        self.add_codex_catalog(&mut catalog).await;
        add_claude_catalog(&mut catalog).await;
        catalog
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

    pub(in crate::runtime_work::handler) fn antigravity_local_model(
        &self,
        id: &str,
    ) -> Option<Value> {
        let registry = self
            .local_runner_models
            .lock()
            .expect("local runner models lock");
        let position = *registry.acp_by_id.get(id)?;
        Some(registry.models[position]["modelConfig"].clone())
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
        let resolved = if config["wework_model_interface"] == "openai-chat-completions" {
            identity
                .as_str()
                .and_then(|id| self.antigravity_local_model(id))
                .filter(|resolved| resolved["model_provider"] == config["model_provider"])
        } else {
            self.local_runner_models
                .lock()
                .expect("local runner models lock")
                .config(identity, &config["model_provider"])
        }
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

pub(in crate::runtime_work) fn claude_explicit_provider(env: &Value) -> Option<&str> {
    env.get("WEGENT_CLAUDE_PROVIDER_ID")
        .and_then(Value::as_str)
        .filter(|provider| !provider.trim().is_empty())
}

fn claude_runner_models(settings: &Value) -> Result<Vec<Value>, AppIpcError> {
    let env = settings.get("env").unwrap_or(&Value::Null);
    let explicit_provider = claude_explicit_provider(env);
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
    claude_service_endpoint(env).map(|(_, provider)| provider)
}

pub(in crate::runtime_work) fn claude_service_endpoint(
    env: &Value,
) -> Result<(url::Url, String), AppIpcError> {
    let invalid_endpoint =
        || AppIpcError::new("claude_catalog_invalid", "Invalid Claude service URL");
    let endpoint = match env.get("ANTHROPIC_BASE_URL") {
        Some(Value::String(value)) if !value.trim().is_empty() => value.trim(),
        None | Some(Value::String(_)) => "https://api.anthropic.com",
        Some(_) => return Err(invalid_endpoint()),
    };
    let mut url = url::Url::parse(endpoint).map_err(|_| invalid_endpoint())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(invalid_endpoint());
    }
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    url.set_fragment(None);
    let base = url.clone();
    url.set_username("").map_err(|_| invalid_endpoint())?;
    url.set_password(None).map_err(|_| invalid_endpoint())?;
    let endpoint = url.as_str();
    if endpoint == "https://api.anthropic.com/" {
        return Ok((base, "anthropic".to_owned()));
    }
    // Keep endpoint details out of the reported model identity and account label.
    Ok((
        base,
        format!("claude:{:x}", Sha256::digest(endpoint.as_bytes())),
    ))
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
    #[allow(clippy::await_holding_lock)] // Isolate the native model fixture and process state.
    async fn runner_catalog_rejects_shutdown_during_model_discovery() {
        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _homes: Vec<_> = [
            "WEGENT_EXECUTOR_HOME",
            "CODEX_HOME",
            "WEGENT_CODEX_HOME",
            "WEGENT_WORKBENCH_HOME",
            "WEGENT_CLAUDE_HOME",
        ]
        .into_iter()
        .map(|key| crate::test_env::ScalarEnv::set(key, root.path().to_str().unwrap()))
        .collect();
        let mut handler = RuntimeWorkRpcHandler::new("cloud-device", "unused");
        fs::write(
            root.path().join("auth.json"),
            r#"{"auth_mode":"chatgpt","tokens":{"access_token":"test-token"}}"#,
        )
        .unwrap();
        let native = root.path().join("native");
        super::super::tests::native_history_test_support::install_native_model_discovery(
            &mut handler,
            &native,
        );
        handler.codex_app_server.detach_shutdown_state_for_test();
        let initial = handler.runner_catalog().await.unwrap();
        assert!(initial["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|model| { model["runtime"] == "codex" && model["is_default"] == true }));

        let requests_path = native.join("requests.jsonl");
        let config_reads = || {
            fs::read_to_string(&requests_path)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .filter(|entry| entry["method"] == "config/read")
                .count()
        };
        let before = config_reads();
        fs::write(native.join("config_read.defer"), "").unwrap();
        let (catalog, ()) = tokio::join!(handler.runner_catalog(), async {
            tokio::time::timeout(Duration::from_secs(5), async {
                while config_reads() == before {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("catalog discovery must reach config/read before shutdown");
            handler
                .codex_app_server
                .simulate_executor_shutdown_for_test()
                .await;
        });
        assert_eq!(catalog.unwrap_err().code, "executor_shutdown");
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Isolate CODEX_BINARY_PATH lookup.
    async fn runner_catalog_includes_codex_runtime_when_binary_exists_even_if_model_list_fails() {
        let _lock = crate::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        let codex_home = dir.path().join("codex");
        let _codex_home =
            crate::test_env::ScalarEnv::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
        let failing_codex = dir.path().join("codex-bin.exe");
        crate::test_env::install_codex_script(&failing_codex, "#!/bin/sh\nexit 1\n");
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
        let probe = handler.runner_installations().await.unwrap();
        assert_eq!(probe["installations"]["codex"], true);
        assert_eq!(probe["installations"]["claude_code"], false);
        for preset in ACP_PRESETS.iter() {
            let row = inventory["provider_instances"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["id"] == preset.id)
                .unwrap();
            assert_eq!(row["available"], false);
            assert!(row["installed"].is_boolean());
            assert_eq!(row["installed"], probe["installations"][preset.id]);
            assert!(row.get("executable").is_none());
        }
        assert!(!super::super::acp_providers::provider_db_path().exists());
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

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Isolate CODEX_HOME, OPENAI_API_KEY, and native fixture.
    async fn runner_catalog_omits_unauthenticated_official_codex_models_while_keeping_runtime_and_local_models(
    ) {
        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _homes: Vec<_> = [
            "WEGENT_EXECUTOR_HOME",
            "CODEX_HOME",
            "WEGENT_CODEX_HOME",
            "WEGENT_WORKBENCH_HOME",
            "WEGENT_CLAUDE_HOME",
        ]
        .into_iter()
        .map(|key| crate::test_env::ScalarEnv::set(key, root.path().to_str().unwrap()))
        .collect();
        let _api_key = crate::test_env::ScalarEnv::set("OPENAI_API_KEY", "");
        let mut handler = RuntimeWorkRpcHandler::new("cloud-device", "unused");
        let native = root.path().join("native");
        super::super::tests::native_history_test_support::install_native_model_discovery(
            &mut handler,
            &native,
        );
        handler
            .replace_local_runner_models(json!({"models":[local_model("secret-token")]}))
            .unwrap();

        let unauthenticated = handler.runner_catalog().await.unwrap();
        assert!(unauthenticated["runtimes"]
            .as_array()
            .unwrap()
            .contains(&json!("codex")));
        let models = unauthenticated["models"].as_array().unwrap();
        assert!(
            !models
                .iter()
                .any(|model| model["runtime"] == "codex" && model["provider"] == "openai"),
            "Unauthenticated cloud/remote runner catalog must not expose official OpenAI GPT models"
        );
        assert!(
            models.iter().any(|model| {
                model["runtime"] == "codex" && model["model_id"] == "local-model:company"
            }),
            "Local custom Codex models must remain visible without OpenAI login"
        );

        fs::write(root.path().join("auth.json"), r#"{"auth_mode":"chatgpt"}"#).unwrap();
        let mode_only = handler.runner_catalog().await.unwrap();
        assert!(
            !mode_only["models"]
                .as_array()
                .unwrap()
                .iter()
                .any(|model| model["runtime"] == "codex" && model["provider"] == "openai"),
            "auth.json with only auth_mode and no credentials must not expose official OpenAI models"
        );

        // Keychain-only Codex login (no auth.json / OPENAI_API_KEY) surfaces via account/read.
        let _ = fs::remove_file(root.path().join("auth.json"));
        fs::write(
            native.join("account_read.json"),
            r#"{"account":{"type":"chatgpt","email":"keychain@example.test"}}"#,
        )
        .unwrap();
        let keychain_authenticated = handler.runner_catalog().await.unwrap();
        assert!(
            keychain_authenticated["models"]
                .as_array()
                .unwrap()
                .iter()
                .any(|model| model["runtime"] == "codex" && model["provider"] == "openai"),
            "Keychain-backed Codex login must preserve official OpenAI models in runner catalog"
        );
        fs::write(native.join("account_read.json"), r#"{"account":null}"#).unwrap();

        fs::write(
            root.path().join("auth.json"),
            r#"{"auth_mode":"chatgpt","tokens":{"access_token":"test-token"}}"#,
        )
        .unwrap();
        let authenticated = handler.runner_catalog().await.unwrap();
        assert!(
            authenticated["models"]
                .as_array()
                .unwrap()
                .iter()
                .any(|model| model["runtime"] == "codex" && model["provider"] == "openai"),
            "Authenticated Codex runner catalog must include official OpenAI models"
        );
    }
}
