// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl RuntimeWorkRpcHandler {
    pub(super) async fn add_codex_catalog(&self, catalog: &mut RunnerCatalog) {
        let mut models = Vec::new();
        let RunnerCatalog {
            runtimes, errors, ..
        } = catalog;
        match self
            .list_codex_models(json!({"includeHidden": false}))
            .await
        {
            Ok(catalog) => {
                runtimes.push("codex");
                let has_official_model = catalog
                    .get("data")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .any(|model| {
                        model.get("providerId").and_then(Value::as_str)
                            == Some(CODEX_OFFICIAL_PROVIDER_ID)
                    });
                let official_auth_configured =
                    has_official_model && self.codex_official_auth_available().await;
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
                    if provider == CODEX_OFFICIAL_PROVIDER_ID && !official_auth_configured {
                        continue;
                    }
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
            Err(error) if error.code == "codex_not_installed" => {
                catalog.codex_missing = true;
                return;
            }
            Err(_) => {
                errors.push("codex_catalog_unavailable");
                // Installed harnesses can serve cloud models without a native account.
                if self.codex_app_server.binary_installed().await {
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

    pub(super) fn public_local_runner_models(&self) -> Vec<Value> {
        self.local_runner_models
            .lock()
            .expect("local runner models lock")
            .models
            .iter()
            .filter(|model| model["runtime"] == "codex")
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
}

fn runner_model_identity(model: &Value) -> (Option<&str>, Option<&str>) {
    (model["provider"].as_str(), model["model_id"].as_str())
}
