//! Model credentials enter only through the authenticated desktop IPC channel.
use super::*;
use std::collections::BTreeMap;

#[derive(Default)]
pub(in crate::runtime_work::handler) struct CreationModelProfiles {
    profiles: Vec<Value>,
    positions: BTreeMap<(String, String), usize>,
}

impl CreationModelProfiles {
    fn find(&self, runtime: &str, name: &str) -> Option<&Value> {
        let index = self.positions.get(&(runtime.to_owned(), name.to_owned()))?;
        self.profiles.get(*index)
    }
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
        let mut positions = BTreeMap::new();
        for (position, profile) in profiles.iter().enumerate() {
            let runtime = profile["runtime"].as_str().unwrap_or_default();
            let name = profile["modelName"].as_str().unwrap_or_default();
            if !matches!(runtime, "codex" | "claude_code" | "text")
                || name.trim().is_empty()
                || !profile["modelConfig"].is_object()
                || positions
                    .insert((runtime.to_owned(), name.to_owned()), position)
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
            profiles: profiles.clone(),
            positions,
        };
        Ok(json!({"success":true,"count":profiles.len()}))
    }

    pub(in super::super) fn creation_profile_catalog(&self) -> Vec<Value> {
        self.creation_model_profiles
            .lock()
            .map(|profiles| {
                profiles
                    .profiles
                    .iter()
                    .filter(|profile| profile["runtime"] != "text")
                    .map(|profile| {
                        json!({
                            "runtime": profile["runtime"],
                            "modelName": profile["modelName"],
                            "modelType": "runtime",
                            "label": profile["label"],
                            "source": "model_interface",
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    pub(super) async fn creation_supervisor_model_config(
        &self,
        selection: &Value,
    ) -> Result<Value, AppIpcError> {
        if selection["modelType"] != "runtime" {
            return self
                .creation_model_config("codex", selection, &Value::Null)
                .await;
        }
        let name = selection["modelName"].as_str().unwrap_or_default();
        let direct = self
            .creation_model_profiles
            .lock()
            .map_err(|_| creation_error("Model registry unavailable"))?
            .find("text", name)
            .map(|profile| profile["modelConfig"].clone());
        if let Some(config) = direct {
            self.validate_supervisor_runtime_config(&config)?;
            return Ok(config);
        }
        if name.starts_with("local-model:") {
            return Err(creation_error(
                "Supervisor model API profile is unavailable",
            ));
        }
        let config = self
            .creation_model_config("codex", selection, &Value::Null)
            .await?;
        self.validate_supervisor_runtime_config(&config)?;
        Ok(config)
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
        if runtime == "acp" {
            let options = &selection["options"];
            if model_type != "runtime" {
                return Err(creation_error("Choose a model from the ACP execution tool"));
            }
            let id = string_field(options, "providerInstanceId")
                .or_else(|| string_field(options, "runnerModelProvider"))
                .ok_or_else(|| creation_error("ACP provider instance is required"))?;
            let handler = self.clone();
            tokio::task::spawn_blocking(move || handler.resolve_acp_provider(&id))
                .await
                .map_err(|_| creation_error("Could not read the ACP provider instance"))??;
            let native_name =
                string_field(options, "nativeModelId").unwrap_or_else(|| name.to_owned());
            return Ok(json!({"model_id": native_name}));
        }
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
        if let Some(config) = self
            .creation_model_profiles
            .lock()
            .map_err(|_| creation_error("Model registry unavailable"))?
            .find(runtime, name)
            .map(|profile| profile["modelConfig"].clone())
        {
            return Ok(config);
        }
        let native_models = self.built_in_runtime_models(runtime).await;
        let provider = selection
            .pointer("/options/runnerModelProvider")
            .or_else(|| selection.pointer("/options/codexProviderId"))
            .and_then(Value::as_str);
        let models = native_models
            .iter()
            .filter(|model| {
                model["runtime"] == runtime
                    && model["model_id"] == name
                    && provider.is_none_or(|provider| model["provider"] == provider)
            })
            .take(2)
            .collect::<Vec<_>>();
        if models.len() != 1 {
            return Err(creation_error(if models.len() > 1 {
                "Model provider is ambiguous; select an exact provider"
            } else {
                "Selected model is unavailable on this device; refresh the Wework model catalog"
            }));
        }
        let provider = &models[0]["provider"];
        Ok(if runtime == "codex" {
            codex_runtime_model_config(name, provider, &Value::Null)
        } else {
            json!({"model_id": name, "model_provider": provider})
        })
    }
}
