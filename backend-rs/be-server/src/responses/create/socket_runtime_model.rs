// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::permissions::ResourceLookup;
use serde_json::{Map, Value, json};

use brz_http_server::StatusCode;

use super::model_config::{ModelConfigError, extract_model_config};
use super::request::{BuildExecutionRequestInput, model_resolution_error};
use super::resolution;
use crate::http_compat::FastApiError;
use wegent_execution_preparation::codex_catalog::catalog_for_upstream;
use wegent_execution_preparation::codex_upstream::{text, upstream_options};

pub(super) async fn resolve(
    lookup: ResourceLookup<'_>,
    input: &BuildExecutionRequestInput<'_>,
    options: Option<&Value>,
) -> Result<Option<Map<String, Value>>, FastApiError> {
    let labels = &input.task_json["metadata"]["labels"];
    let Some(name) = labels["modelId"].as_str().filter(|name| !name.is_empty()) else {
        return Ok(None);
    };
    if labels["forceOverrideBotModel"] != "true" || labels["forceOverrideBotModelType"] != "runtime"
    {
        return Ok(None);
    }
    resolution::check_model_override(
        lookup.mysql,
        lookup.entity_resolvers,
        lookup.redis,
        input.user_id,
        &input.bot.json.0["spec"],
        &input.bot.name,
        Some(name),
    )
    .await
    .map_err(model_resolution_error)?;

    runtime_config(lookup, Some(input.user_id), name, options)
        .await
        .map(Some)
}

/// A collaboration grant supplies instructions only. With no lookup owner
/// the native runtime name must never resolve a same-named cloud credential.
pub(super) async fn runtime_config(
    lookup: ResourceLookup<'_>,
    owner: Option<i64>,
    name: &str,
    options: Option<&Value>,
) -> Result<Map<String, Value>, FastApiError> {
    let official = name == "codex-gpt-5.5";
    let mut config = Map::from_iter([
        ("model".into(), json!("openai")),
        (
            "model_id".into(),
            json!(if official { "gpt-5.5" } else { name }),
        ),
        ("api_format".into(), json!("responses")),
        ("protocol".into(), json!("openai-responses")),
    ]);
    if let Some(user_id) = owner.filter(|_| !official) {
        match resolution::resolve_model_for_bot(
            lookup.mysql,
            lookup.entity_resolvers,
            lookup.redis,
            user_id,
            name,
        )
        .await
        {
            Ok(Some(model)) => apply_crd(&mut config, &model.json.0["spec"], name)?,
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, "Codex Runtime Model lookup failed"),
        }
    }
    for (key, aliases) in [
        (
            "model_provider",
            &["codexProviderId", "codex_model_provider"][..],
        ),
        (
            "provider_name",
            &["codexProviderName", "codex_provider_name"][..],
        ),
    ] {
        if let Some(value) = options.and_then(|options| text(options, aliases)) {
            config.insert(key.into(), json!(value));
        }
    }
    let catalog = options
        .and_then(explicit_catalog_id)
        .or_else(|| config.get("codex_catalog_model_id").and_then(Value::as_str))
        .or_else(|| {
            (!official)
                .then(|| {
                    config
                        .get("model_id")
                        .and_then(Value::as_str)
                        .and_then(catalog_for_upstream)
                })
                .flatten()
        });
    if let Some(catalog) = catalog {
        config.insert("codex_catalog_model_id".into(), json!(catalog));
    }
    if config.contains_key("codex_catalog_model_id") {
        config.insert("codex_responses_compat_proxy".into(), json!(true));
    }
    Ok(config)
}

fn apply_crd(
    config: &mut Map<String, Value>,
    spec: &Value,
    name: &str,
) -> Result<(), FastApiError> {
    let full = match extract_model_config(spec) {
        Ok(full) => full,
        Err(ModelConfigError::NoEnv) => return Ok(()),
        Err(ModelConfigError::MaskedApiKey | ModelConfigError::CryptoConfiguration) => {
            return Err(FastApiError::detail(
                StatusCode::SERVICE_UNAVAILABLE,
                "Cloud model credentials are unavailable; check the encryption configuration",
            ));
        }
    };
    let options = upstream_options(spec, &full)?;
    let full = Value::Object(full);
    config.insert(
        "model_id".into(),
        json!(text(&full, &["model_id"]).unwrap_or(name)),
    );
    for key in ["base_url", "api_key"] {
        config.insert(
            key.into(),
            json!(full[key].as_str().unwrap_or_default().trim()),
        );
    }
    for key in [
        "default_headers",
        "context_window",
        "max_output_tokens",
        "temperature",
        "think_config",
    ] {
        if !full[key].is_null() {
            config.insert(key.into(), full[key].clone());
        }
    }
    let env = &spec["modelConfig"]["env"];
    if let Some(id) = explicit_catalog_id(env) {
        config.insert("codex_catalog_model_id".into(), json!(id));
    }
    config.extend(options);
    Ok(())
}

fn explicit_catalog_id(options: &Value) -> Option<&str> {
    text(
        options,
        &[
            "weworkCloudModelCodexCatalogModelId",
            "weworkCloudModelCatalogModelId",
            "codex_catalog_model_id",
            "codexCatalogModelId",
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_runtime_protocol_and_explicit_anthropic_endpoint() {
        let spec = json!({"modelConfig":{"env":{
            "model": "claude", "model_id": "claude-provider", "base_url": "https://example.test/",
            "api_key": "sk-test-key", "DEFAULT_HEADERS": {"X-Test":"value"}
        }}});
        let mut config = Map::from_iter([("protocol".into(), json!("openai-responses"))]);
        apply_crd(&mut config, &spec, "model").unwrap();
        assert_eq!(config["protocol"], "openai-responses");
        assert_eq!(config["upstream_api_format"], "anthropic-messages");
        assert_eq!(config["responses_url"], "https://example.test/v1/messages");
        assert_eq!(config["default_headers"]["X-Test"], "value");
        assert_eq!(config["model_id"], "claude-provider");
    }

    #[test]
    fn derives_catalog_only_for_known_upstream_models() {
        assert_eq!(
            catalog_for_upstream("deepseek-flash"),
            Some("wework-deepseek-v4-flash")
        );
        assert_eq!(catalog_for_upstream("my-custom-provider"), None);
    }
}
