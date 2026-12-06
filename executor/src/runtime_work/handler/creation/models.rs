//! Model credentials enter only through the authenticated desktop IPC channel.
use super::*;
use std::collections::BTreeMap;

#[derive(Default)]
pub(in super::super) struct CreationModelProfiles {
    rows: Vec<Value>,
    by_runtime: BTreeMap<String, BTreeMap<String, usize>>,
}

pub(in super::super) fn codex_runtime_model_config(
    name: &str,
    provider: &Value,
    inherited: &Value,
) -> Value {
    let mut config = inherited
        .as_object()
        .cloned()
        .map(Value::Object)
        .unwrap_or_else(|| json!({}));
    config["model_id"] = json!(name);
    config["model_provider"] = provider.clone();
    if !config["runtime_config"].is_object() {
        config["runtime_config"] = config
            .get("runtimeConfig")
            .filter(|runtime| runtime.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
    }
    if !config["runtime_config"]["codex"].is_object() {
        config["runtime_config"]["codex"] = json!({});
    }
    config["runtime_config"]["codex"]["use_user_config"] = json!(true);
    config["runtime_config"]["codex"]["configured"] = json!(true);
    config
}

impl RuntimeWorkRpcHandler {
    pub(in super::super) async fn refresh_persisted_model_credentials(
        &self,
        payload: &mut Value,
    ) -> Result<(), AppIpcError> {
        let Some(selection) = normalized_selection(payload)? else {
            return Ok(());
        };
        if !matches!(
            selection["modelType"].as_str(),
            Some("public" | "user" | "group")
        ) {
            return Ok(());
        }
        let runtime = payload["runtime"].as_str().unwrap_or("codex");
        // A persisted model identity is reusable; its access token is not.
        let current = self
            .creation_model_config(runtime, &selection, &Value::Null)
            .await?;
        for key in ["modelConfig", "executionRequest", "execution_request"] {
            if !payload[key].is_object() {
                continue;
            }
            let config = if key == "modelConfig" {
                &mut payload[key]
            } else {
                &mut payload[key]["model_config"]
            };
            if !config.is_object() {
                *config = current.clone();
            } else {
                for field in ["api_key", "base_url", "default_headers"] {
                    config[field] = current[field].clone();
                }
            }
        }
        Ok(())
    }

    pub(in super::super) fn sync_creation_model_profiles(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let profiles = payload["profiles"]
            .as_array()
            .ok_or_else(|| creation_error("Model profiles must be an array"))?;
        let mut by_runtime = BTreeMap::<String, BTreeMap<String, usize>>::new();
        for (index, profile) in profiles.iter().enumerate() {
            let runtime = profile["runtime"].as_str().unwrap_or_default();
            let name = profile["modelName"].as_str().unwrap_or_default();
            if !matches!(runtime, "codex" | "claude_code")
                || name.trim().is_empty()
                || !profile["modelConfig"].is_object()
                || by_runtime
                    .entry(runtime.to_owned())
                    .or_default()
                    .insert(name.to_owned(), index)
                    .is_some()
            {
                return Err(creation_error(
                    "Invalid or duplicate creation model profile",
                ));
            }
        }
        *self
            .creation_model_profiles
            .lock()
            .map_err(|_| creation_error("Model registry unavailable"))? = CreationModelProfiles {
            rows: profiles.clone(),
            by_runtime,
        };
        Ok(json!({"success":true,"count":profiles.len()}))
    }

    pub(in super::super) fn creation_profile_catalog(&self) -> Vec<Value> {
        self.creation_model_profiles
            .lock()
            .map(|profiles| {
                profiles.rows.iter().map(|profile| json!({
            "runtime":profile["runtime"],"modelName":profile["modelName"],"modelType":"runtime",
            "label":profile["label"],"source":"model_interface"
        })).collect()
            })
            .unwrap_or_default()
    }

    pub(in super::super) async fn resolve_fork_model_config(
        &self,
        selection: &Value,
        saved_selection: Option<&Value>,
        inherited: &Value,
        connection: &ConnectionConfig,
    ) -> Result<(Value, bool), AppIpcError> {
        let name = selection["modelName"]
            .as_str()
            .filter(|name| !name.is_empty())
            .ok_or_else(|| creation_error("Model name is required"))?;
        let model_type = selection["modelType"].as_str().unwrap_or("runtime");
        if model_type != "runtime" {
            // An identical Cloud identity can reuse configuration only with this
            // installation's current gateway credential.
            let gateway = crate::agents::runtime_capabilities::api_url(
                &connection.backend_url,
                "/api/runtime-work/llm-responses-proxy",
            )
            .ok();
            let inherited = if inherited["api_key"].as_str() == Some(connection.auth_token.as_str())
                && gateway
                    .as_deref()
                    .is_some_and(|gateway| inherited["base_url"] == gateway)
            {
                inherited
            } else {
                &Value::Null
            };
            return self
                .creation_model_config("codex", selection, inherited)
                .await
                .map(|config| (config, false));
        }

        let provider = selected_native_provider(selection);
        let saved_provider = saved_selection.and_then(selected_native_provider);
        let inherited_identity = inherited
            .get("wework_local_model_id")
            .unwrap_or(&inherited["model_id"]);
        let matches_saved_model = saved_selection.is_some_and(|saved| {
            saved["modelName"] == name
                && saved["modelType"].as_str().unwrap_or("runtime") == "runtime"
        }) && saved_provider == provider
            && inherited_identity == name
            && provider.is_none_or(|provider| inherited["model_provider"] == provider)
            && inherited["wework_model_kind"] != "cloud";
        if matches_saved_model {
            // Saved local references still go through the usual credential refresh.
            return Ok((inherited.clone(), false));
        }
        let profile = self
            .creation_model_profile("codex", name)?
            .filter(|config| provider.is_none_or(|provider| config["model_provider"] == provider));
        if name.starts_with("local-model:") {
            let provider = provider.or_else(|| profile.as_ref()?.get("model_provider")?.as_str());
            return self
                .resolve_fork_local_runner_model(name, provider)?
                .map(|config| (config, true))
                .ok_or_else(|| {
                    creation_error(
                        "Selected model is unavailable on this device; refresh the Wework model catalog",
                    )
                });
        }
        if let Some(config) = profile {
            return Ok((config, false));
        }

        // Codex discovery only exposes model/list. Keep the user-selected model
        // lookup on this runtime and skip the multi-runtime catalog and merge.
        let catalog = self
            .list_codex_models(json!({"includeHidden": false}))
            .await?;
        let configs: Vec<_> = catalog["data"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|model| {
                model.get("model").unwrap_or(&model["id"]) == name
                    && model["hidden"] != true
                    && model["providerId"].is_string()
                    && provider.is_none_or(|provider| model["providerId"] == provider)
            })
            .map(|model| codex_runtime_model_config(name, &model["providerId"], &Value::Null))
            .take(2)
            .collect();
        match configs.as_slice() {
            [config] => Ok((config.clone(), false)),
            [] => Err(creation_error(
                "Selected model is unavailable on this device; refresh the Wework model catalog",
            )),
            _ => Err(creation_error(
                "Model provider is ambiguous; select an exact provider",
            )),
        }
    }

    fn creation_model_profile(
        &self,
        runtime: &str,
        name: &str,
    ) -> Result<Option<Value>, AppIpcError> {
        let profiles = self
            .creation_model_profiles
            .lock()
            .map_err(|_| creation_error("Model registry unavailable"))?;
        Ok(profiles
            .by_runtime
            .get(runtime)
            .and_then(|models| models.get(name))
            .map(|index| profiles.rows[*index]["modelConfig"].clone()))
    }

    pub(in super::super) async fn creation_model_config(
        &self,
        runtime: &str,
        selection: &Value,
        inherited: &Value,
    ) -> Result<Value, AppIpcError> {
        let name = selection["modelName"]
            .as_str()
            .ok_or_else(|| creation_error("Model name is required"))?;
        let model_type = selection["modelType"].as_str().unwrap_or("runtime");
        if ["public", "user", "group"].contains(&model_type) {
            let options = &selection["options"];
            let owner = &options["weworkCloudModelResourceUserId"];
            let owner = owner
                .as_u64()
                .or_else(|| owner.as_str().and_then(|value| value.parse().ok()))
                .ok_or_else(|| creation_error("Cloud model owner is required"))?;
            let namespace = options["weworkCloudModelNamespace"]
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| creation_error("Cloud model namespace is required"))?;
            if inherited["model_id"] == name
                && inherited.pointer("/default_headers/X-Wegent-Model-Type")
                    == Some(&json!(model_type))
                && inherited.pointer("/default_headers/X-Wegent-Model-Namespace")
                    == Some(&json!(namespace))
                && inherited.pointer("/default_headers/X-Wegent-Model-User-Id")
                    == Some(&json!(owner.to_string()))
            {
                return Ok(inherited.clone());
            }
            let mut payload = json!({"runnerRouting":{"model":{"runtime":runtime,"source":"cloud","cloud_model":{
                "name":name,"type":model_type,"namespace":namespace,"resource_user_id":owner}}},"executionRequest":{"model_config":{}}});
            self.materialize_runner_cloud_models(&mut payload).await?;
            return Ok(payload["executionRequest"]["model_config"].clone());
        }
        if model_type != "runtime" {
            return Err(creation_error("Unsupported model type"));
        }
        if let Some(config) = self.creation_model_profile(runtime, name)? {
            return Ok(config);
        }
        let catalog = self.runner_catalog().await?;
        let provider = selection
            .pointer("/options/runnerModelProvider")
            .or_else(|| selection.pointer("/options/codexProviderId"))
            .and_then(Value::as_str);
        let models = catalog["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|model| {
                model["runtime"] == runtime
                    && model["model_id"] == name
                    && provider.is_none_or(|provider| model["provider"] == provider)
            })
            .collect::<Vec<_>>();
        if models.len() != 1 {
            return Err(creation_error(if models.len() > 1 {
                "Model provider is ambiguous; select an exact provider"
            } else {
                "Selected model is unavailable on this device; refresh the Wework model catalog"
            }));
        }
        Ok(codex_runtime_model_config(
            name,
            &models[0]["provider"],
            &Value::Null,
        ))
    }
}

fn selected_native_provider(selection: &Value) -> Option<&str> {
    selection
        .pointer("/options/runnerModelProvider")
        .or_else(|| selection.pointer("/options/codexProviderId"))
        .and_then(Value::as_str)
}
