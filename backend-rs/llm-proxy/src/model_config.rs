// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Model CRD configuration extraction for the LLM proxy gateway.
//!
//! Mirrors `app/services/chat/config/model_resolver._extract_model_config`,
//! `_process_model_config_placeholders`, `resolve_llm_proxy_protocol`,
//! `_resolve_upstream_target`, `_join_upstream_url`, and
//! `llm_proxy_service._validate_model_access`. Only the fields the proxy
//! consumes are projected; the optional capability/codex-catalog fields the
//! source logs are not read on this path.

use brz_http_server::StatusCode;
use serde_json::{Map, Value};

use crate::ModelLookup;
use crate::auth::UserRow;
use crate::http_compat::FastApiError;

/// `WEGENT_IDENTITY_HEADER_MARKER`.
const WEGENT_IDENTITY_HEADER_MARKER: &str = "wegent-agent-";
/// `_extract_model_config`'s `base_url` default.
const DEFAULT_BASE_URL: &str = "https://api.openai.com/v1";
/// `_extract_model_config`'s `model_id` default.
const DEFAULT_MODEL_ID: &str = "gpt-4";

/// The resolved Model CRD configuration consumed by the proxy.
#[derive(Debug, Default)]
pub struct ModelConfig {
    /// The processed `api_key`.
    pub api_key: String,
    /// The raw Model CRD `api_key` when it carried a placeholder, mirroring the
    /// source's `_api_key_template`.
    pub api_key_template: Option<String>,
    pub base_url: String,
    pub model_id: String,
    /// `modelConfig.context_window` parsed by `positive_token_limit`. The LLM
    /// proxy uses it to size Anthropic Messages context-overflow errors.
    pub context_window: Option<i64>,
    /// `default_headers` after placeholder processing, in declaration order.
    pub default_headers: Vec<(String, String)>,
    pub api_format: Option<String>,
    pub protocol: Option<String>,
}

/// The shared wire protocol a Model CRD maps to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    OpenAiResponses,
    OpenAiChatCompletions,
    AnthropicMessages,
}

/// `extract_and_process_model_config`.
pub fn extract_and_process_model_config(
    spec: &Value,
    user_id: i64,
    user_name: &str,
) -> Result<ModelConfig, FastApiError> {
    extract_effective_model_config(spec, user_id, user_name, None)
}

pub(super) fn extract_effective_model_config(
    spec: &Value,
    user_id: i64,
    user_name: &str,
    interface: Option<&str>,
) -> Result<ModelConfig, FastApiError> {
    let mut config = extract_model_config_value(spec)?;
    if let Some(interface) = interface {
        select_model_interface(spec, &mut config, interface)?;
    }
    process_value_placeholders(&mut config, user_id, user_name);
    Ok(model_config_from_value(&config))
}

/// Resolve an explicitly selected interface on the already-authorized Model.
fn select_model_interface(
    spec: &Value,
    config: &mut Map<String, Value>,
    interface: &str,
) -> Result<(), FastApiError> {
    let protocol = match interface {
        "openai-responses" | "openai-chat-completions" | "anthropic-messages" => interface,
        _ => {
            return Err(FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "Unknown model interface",
            ));
        }
    };
    let endpoint = spec["modelConfig"]["interfaces"][protocol]
        .as_object()
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::BAD_REQUEST, "Model interface is unavailable")
        })?;
    if endpoint
        .keys()
        .any(|key| !matches!(key.as_str(), "base_url" | "model_id"))
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Invalid model interface fields",
        ));
    }
    for (key, value) in endpoint {
        let value = value
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid model interface value")
            })?;
        config.insert(key.clone(), Value::String(value.to_owned()));
    }
    config.insert("protocol".into(), Value::String(protocol.to_owned()));
    config.remove("api_format");
    Ok(())
}

/// `extract_and_process_model_config` plus
/// `model_credential_service.with_model_api_key_template`: the full processed
/// `model_config` dict the stateless runtime forwards to chat_shell.
pub fn processed_model_config(
    spec: &Value,
    user_id: i64,
    user_name: &str,
) -> Result<Value, FastApiError> {
    let mut config = extract_model_config_value(spec)?;
    process_value_placeholders(&mut config, user_id, user_name);
    Ok(Value::Object(config))
}

/// `_extract_model_config` plus the `_api_key_template` key
/// `with_model_api_key_template` appends. The source dict is built in
/// declaration order and the template is inserted last.
fn extract_model_config_value(spec: &Value) -> Result<Map<String, Value>, FastApiError> {
    let model_config = spec.get("modelConfig").and_then(Value::as_object);
    let env = model_config
        .and_then(|config| config.get("env"))
        .and_then(Value::as_object)
        // The source raises `ValueError("Model config has no env configuration")`
        // which reaches the application's unhandled-exception handler.
        .ok_or_else(FastApiError::unhandled)?;

    let raw_api_key = string_field(env.get("api_key"));
    let api_key = decrypt_model_api_key(&raw_api_key)?;
    let base_url = string_or(env.get("base_url"), DEFAULT_BASE_URL);
    let model_id = string_or(env.get("model_id"), DEFAULT_MODEL_ID);
    let model = env
        .get("model")
        .cloned()
        .unwrap_or_else(|| Value::String("openai".to_string()));

    let mut headers: Map<String, Value> = default_headers(model_config, env)
        .into_iter()
        .map(|(name, value)| (name, Value::String(value)))
        .collect();
    if let Some(custom) = env.get("custom_headers").and_then(Value::as_object) {
        for (name, value) in custom {
            let Some(value) = value.as_str() else {
                continue;
            };
            headers.insert(name.clone(), Value::String(value.to_owned()));
        }
    }

    let (protocol, api_format) = resolve_value_format(spec, model_config, env);

    let mut config = Map::new();
    config.insert("api_key".to_string(), Value::String(api_key));
    config.insert("base_url".to_string(), Value::String(base_url));
    config.insert("model_id".to_string(), Value::String(model_id));
    config.insert("model".to_string(), model);
    config.insert("default_headers".to_string(), Value::Object(headers));
    config.insert(
        "api_format".to_string(),
        api_format.map_or(Value::Null, Value::String),
    );
    config.insert(
        "protocol".to_string(),
        protocol.map_or(Value::Null, Value::String),
    );
    config.insert(
        "context_window".to_string(),
        model_config
            .and_then(|config| config.get("context_window"))
            .cloned()
            .unwrap_or(Value::Null),
    );
    config.insert(
        "max_output_tokens".to_string(),
        model_config
            .and_then(|config| config.get("max_output_tokens"))
            .cloned()
            .unwrap_or(Value::Null),
    );
    config.insert(
        "modelType".to_string(),
        spec.get("modelType").cloned().unwrap_or(Value::Null),
    );
    config.insert(
        "videoConfig".to_string(),
        spec.get("videoConfig").cloned().unwrap_or(Value::Null),
    );
    config.insert("think_config".to_string(), think_config(env));
    config.insert(
        "temperature".to_string(),
        env.get("temperature").cloned().unwrap_or(Value::Null),
    );
    if let Some(value) = env
        .get("supports_developer_role")
        .filter(|value| !value.is_null())
    {
        config.insert("supports_developer_role".to_string(), value.clone());
    }
    if let Some(value) = spec.get("imageConfig").filter(|value| !value.is_null()) {
        config.insert("imageConfig".to_string(), value.clone());
    }
    if let Some(capabilities) = model_capabilities(spec, model_config) {
        config.insert("modelCapabilities".to_string(), capabilities);
    }
    if let Some(catalog_id) = codex_catalog_model_id_from_config(env) {
        config.insert(
            "codex_catalog_model_id".to_string(),
            Value::String(catalog_id),
        );
    }
    if raw_api_key.contains("${") {
        config.insert("_api_key_template".to_string(), Value::String(raw_api_key));
    }
    Ok(config)
}

/// Project the resolved dict onto the proxy's typed subset.
fn model_config_from_value(config: &Map<String, Value>) -> ModelConfig {
    ModelConfig {
        api_key: config
            .get("api_key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        api_key_template: config
            .get("_api_key_template")
            .and_then(Value::as_str)
            .map(str::to_string),
        base_url: config
            .get("base_url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        model_id: config
            .get("model_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        context_window: positive_token_limit(config.get("context_window")),
        default_headers: config
            .get("default_headers")
            .and_then(Value::as_object)
            .map(|headers| {
                headers
                    .iter()
                    .map(|(name, value)| (name.clone(), python_str(value)))
                    .collect()
            })
            .unwrap_or_default(),
        api_format: config
            .get("api_format")
            .and_then(Value::as_str)
            .map(str::to_string),
        protocol: config
            .get("protocol")
            .and_then(Value::as_str)
            .map(str::to_string),
    }
}

/// `_extract_model_config`'s `api_format`/`protocol` resolution chain.
fn resolve_value_format(
    spec: &Value,
    model_config: Option<&Map<String, Value>>,
    env: &Map<String, Value>,
) -> (Option<String>, Option<String>) {
    let api_format = spec
        .get("apiFormat")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            model_config
                .and_then(|config| config.get("apiFormat"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .filter(|value| !value.is_empty());
    let mut protocol = spec
        .get("protocol")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            model_config
                .and_then(|config| config.get("protocol"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .filter(|value| !value.is_empty());
    if protocol.is_none() {
        protocol = match string_field(env.get("model"))
            .trim()
            .to_lowercase()
            .as_str()
        {
            "openai" => Some("openai".to_string()),
            "claude" => Some("claude".to_string()),
            _ => None,
        };
    }
    let api_format = api_format.or_else(|| match protocol.as_deref() {
        Some("openai-responses") => Some("responses".to_string()),
        Some("openai") => Some("chat/completions".to_string()),
        _ => None,
    });
    (protocol, api_format)
}

/// `thinking_config = env.get("thinking_config") or env.get("thinkingConfig")`.
fn think_config(env: &Map<String, Value>) -> Value {
    match env.get("thinking_config") {
        Some(value) if json_truthy(value) => value.clone(),
        _ => env.get("thinkingConfig").cloned().unwrap_or(Value::Null),
    }
}

/// `model_spec.get("modelCapabilities") or modelConfig.modelCapabilities`,
/// then [`normalize_model_capabilities`].
fn model_capabilities(spec: &Value, model_config: Option<&Map<String, Value>>) -> Option<Value> {
    let raw = spec
        .get("modelCapabilities")
        .filter(|value| !value.is_null())
        .or_else(|| model_config.and_then(|config| config.get("modelCapabilities")));
    normalize_model_capabilities(raw)
}

/// `normalize_model_capabilities`: strict bool validation for the two known
/// flags with `extra="allow"` and `exclude_none=True`.
fn normalize_model_capabilities(value: Option<&Value>) -> Option<Value> {
    let object = value?.as_object()?;
    let mut normalized = Map::new();
    for key in ["supportsImage", "supportsVideo"] {
        match object.get(key) {
            None => {}
            Some(Value::Bool(flag)) => {
                normalized.insert(key.to_string(), Value::Bool(*flag));
            }
            Some(_) => return None,
        }
    }
    for (key, value) in object {
        if key == "supportsImage" || key == "supportsVideo" || value.is_null() {
            continue;
        }
        normalized.insert(key.clone(), value.clone());
    }
    (!normalized.is_empty()).then(|| Value::Object(normalized))
}

/// `shared.codex_model_catalog.codex_catalog_model_id_from_config`.
fn codex_catalog_model_id_from_config(env: &Map<String, Value>) -> Option<String> {
    for key in ["codex_catalog_model_id", "codexCatalogModelId"] {
        if let Some(value) = env.get(key).and_then(Value::as_str) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Python truthiness for the dict fallbacks the source expresses with `or`.
fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().map(|value| value != 0.0).unwrap_or(true),
        Value::String(value) => !value.is_empty(),
        Value::Array(value) => !value.is_empty(),
        Value::Object(value) => !value.is_empty(),
    }
}

/// `str(value) if value is not None else ""`.
fn python_str(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Bool(true) => "True".to_string(),
        Value::Bool(false) => "False".to_string(),
        Value::Number(number) => number.to_string(),
        other => other.to_string(),
    }
}

/// `positive_token_limit`: parse a positive token count without accepting
/// booleans, matching the source's `int()` conversion.
pub fn positive_token_limit(value: Option<&Value>) -> Option<i64> {
    let parsed = match value? {
        Value::Bool(_) | Value::Null => return None,
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|value| value.trunc() as i64))?,
        Value::String(text) => text.trim().parse::<i64>().ok()?,
        Value::Array(_) | Value::Object(_) => return None,
    };
    (parsed > 0).then_some(parsed)
}

/// `_extract_model_config`'s api_key step: resolve `${ENV}` placeholders, reject
/// the masked `***` value, and decrypt a stored ciphertext.
fn decrypt_model_api_key(raw: &str) -> Result<String, FastApiError> {
    let resolved = if raw.contains("${") {
        resolve_env_placeholder(raw)
    } else {
        raw.to_string()
    };
    if resolved == "***" {
        return Err(credentials_unavailable());
    }
    if resolved.contains("${") {
        return Ok(resolved);
    }
    wegent_identity::repository_credentials::decrypt_git_token(&resolved)
        .map_err(|_| credentials_unavailable())
}

/// `CryptoConfigurationError` mapping in `resolve_llm_proxy_model_config`.
fn credentials_unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Cloud model credentials are unavailable; check the encryption configuration",
    )
}

/// `wework_model_config_options` validation reached from
/// `resolve_llm_proxy_model_config`. The extracted options are unused by the
/// proxy; only the source's `ValueError` → 400 contract is observable here.
pub fn validate_wework_model_config_options(
    spec: &Value,
    model_name: &str,
    config: &ModelConfig,
) -> Result<(), FastApiError> {
    let mode = spec
        .get("modelConfig")
        .and_then(Value::as_object)
        .and_then(|model_config| model_config.get("codex_request_mode"))
        .filter(|value| !value.is_null());
    let Some(mode) = mode else {
        return Ok(());
    };
    let Some(mode) = mode.as_str() else {
        return Err(codex_request_mode_error());
    };
    match mode {
        "auto" | "standard" => Ok(()),
        "passthrough" => {
            // `resolve_llm_proxy_protocol` runs before the options check when the
            // model selects passthrough mode.
            let protocol = resolve_llm_proxy_protocol(model_name, config)?;
            if protocol == Protocol::OpenAiResponses {
                Ok(())
            } else {
                Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    "Codex passthrough requires an OpenAI Responses model",
                ))
            }
        }
        _ => Err(codex_request_mode_error()),
    }
}

/// `wework_model_config_options`' `ValueError` for an unsupported mode.
fn codex_request_mode_error() -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_REQUEST,
        "codex_request_mode must be auto, standard or passthrough",
    )
}

/// `_process_model_config_placeholders` for `api_key` and `default_headers`.
fn process_value_placeholders(config: &mut Map<String, Value>, user_id: i64, user_name: &str) {
    // `data_sources["env"]` captures the raw `default_headers` object before
    // the processed map replaces it.
    let raw_headers = config
        .get("default_headers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(Value::String(api_key)) = config.get("api_key").cloned()
        && !api_key.is_empty()
        && api_key.contains("${")
    {
        let processed =
            replace_placeholders(&api_key, config, &raw_headers, user_id, user_name, &api_key);
        // The source only assigns a truthy replacement.
        if !processed.is_empty() {
            config.insert("api_key".to_string(), Value::String(processed));
        }
    }
    if raw_headers.is_empty() {
        return;
    }
    // The header pass sees the already-updated `api_key`.
    let api_key = config
        .get("api_key")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let processed: Map<String, Value> = raw_headers
        .iter()
        .map(|(name, value)| {
            let value = match value {
                Value::String(template) => Value::String(replace_placeholders(
                    template,
                    config,
                    &raw_headers,
                    user_id,
                    user_name,
                    &api_key,
                )),
                other => other.clone(),
            };
            (name.clone(), value)
        })
        .collect();
    // `strip_empty_wegent_headers` then `encode_wegent_header_values`.
    let processed = processed
        .into_iter()
        .filter(|(name, value)| {
            !(name.to_lowercase().contains(WEGENT_IDENTITY_HEADER_MARKER) && is_blank(value))
        })
        .map(|(name, value)| {
            if name.to_lowercase().contains(WEGENT_IDENTITY_HEADER_MARKER)
                && let Value::String(text) = &value
            {
                return (name, Value::String(encode_wegent_header_value(text)));
            }
            (name, value)
        })
        .collect();
    config.insert("default_headers".to_string(), Value::Object(processed));
}

/// `strip_empty_wegent_headers`' empty test: a missing value or a blank string.
fn is_blank(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.trim().is_empty(),
        _ => false,
    }
}

/// `replace_placeholders_with_sources` over the resolved dict and its raw
/// `default_headers`.
fn replace_placeholders(
    template: &str,
    config: &Map<String, Value>,
    raw_headers: &Map<String, Value>,
    user_id: i64,
    user_name: &str,
    api_key: &str,
) -> String {
    let mut result = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find("${") {
        result.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            result.push_str(&rest[start..]);
            return result;
        };
        result.push_str(&resolve_placeholder(
            &after[..end],
            config,
            raw_headers,
            user_id,
            user_name,
            api_key,
        ));
        rest = &after[end + 1..];
    }
    result.push_str(rest);
    result
}

/// `resolve_value_from_source` over the fixed source set.
fn resolve_placeholder(
    spec: &str,
    config: &Map<String, Value>,
    raw_headers: &Map<String, Value>,
    user_id: i64,
    user_name: &str,
    api_key: &str,
) -> String {
    let (source, path) = spec.split_once('.').unwrap_or(("agent_config", spec));
    match source {
        "user" => match path {
            "id" => user_id.to_string(),
            "name" | "user_name" => user_name.to_string(),
            _ => String::new(),
        },
        "model_config" => match path {
            "api_key" => api_key.to_string(),
            "base_url" => python_str(config.get("base_url").unwrap_or(&Value::Null)),
            "model_id" => python_str(config.get("model_id").unwrap_or(&Value::Null)),
            _ => String::new(),
        },
        // `task_data.user.*` is populated from the caller context; the proxy
        // path has no Team context, so nested Team fields resolve empty.
        "task_data" => match path {
            "user.id" => user_id.to_string(),
            "user.name" | "user.user_name" => user_name.to_string(),
            _ => String::new(),
        },
        "env" => raw_headers.get(path).map(python_str).unwrap_or_default(),
        // `agent_config` is empty on the proxy path.
        _ => String::new(),
    }
}

/// `resolve_env_placeholder`: `${ENV_VAR}` substitution from `os.environ`.
fn resolve_env_placeholder(value: &str) -> String {
    if !value.contains("${") {
        return value.to_string();
    }
    let mut result = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find("${") {
        result.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            result.push_str(&rest[start..]);
            return result;
        };
        let name = &after[..end];
        match std::env::var(name) {
            Ok(resolved) => result.push_str(&resolved),
            // An unknown variable keeps the placeholder verbatim.
            Err(_) => result.push_str(&rest[start..start + 2 + end + 1]),
        }
        rest = &after[end + 1..];
    }
    result.push_str(rest);
    result
}

/// `_extract_model_config`'s `default_headers` resolution chain.
fn default_headers(
    model_config: Option<&serde_json::Map<String, Value>>,
    env: &serde_json::Map<String, Value>,
) -> Vec<(String, String)> {
    if let Some(headers) = model_config
        .and_then(|config| config.get("DEFAULT_HEADERS"))
        .and_then(headers_from_value)
    {
        return headers;
    }
    if let Some(headers) = env.get("DEFAULT_HEADERS").and_then(headers_from_value) {
        return headers;
    }
    if let Some(headers) = executor_env_default_headers() {
        return headers;
    }
    std::env::var("DEFAULT_HEADERS")
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| headers_from_value(&value))
        .unwrap_or_default()
}

/// `settings.EXECUTOR_ENV`'s `DEFAULT_HEADERS`.
fn executor_env_default_headers() -> Option<Vec<(String, String)>> {
    let raw = std::env::var("EXECUTOR_ENV").ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    parsed.get("DEFAULT_HEADERS").and_then(headers_from_value)
}

/// Decode a `DEFAULT_HEADERS` value (object, or a JSON string of an object).
fn headers_from_value(value: &Value) -> Option<Vec<(String, String)>> {
    let object = match value {
        Value::Object(object) => object.clone(),
        Value::String(text) => match serde_json::from_str::<Value>(text).ok()? {
            Value::Object(object) => object,
            _ => return None,
        },
        _ => return None,
    };
    if object.is_empty() {
        return None;
    }
    Some(
        object
            .into_iter()
            .map(|(name, value)| {
                let value = match value {
                    Value::String(value) => value,
                    other => other.to_string(),
                };
                (name, value)
            })
            .collect(),
    )
}

/// `_encode_wegent_header_value`.
fn encode_wegent_header_value(value: &str) -> String {
    use base64::Engine as _;
    if value.is_ascii() {
        return value.to_string();
    }
    format!(
        "b64:{}",
        base64::engine::general_purpose::STANDARD.encode(value.as_bytes())
    )
}

/// `resolve_llm_proxy_protocol`.
pub fn resolve_llm_proxy_protocol(
    model_name: &str,
    config: &ModelConfig,
) -> Result<Protocol, FastApiError> {
    let api_format = config
        .api_format
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let protocol = config
        .protocol
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_lowercase();

    let is_anthropic = matches!(protocol.as_str(), "claude" | "anthropic-messages");
    let is_chat_completions = api_format == "chat/completions"
        || matches!(protocol.as_str(), "openai" | "openai-chat-completions");
    let is_responses = api_format == "responses" || protocol == "openai-responses";

    if protocol == "openai-responses" && api_format == "chat/completions" {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!(
                "Model '{model_name}' has conflicting protocol/apiFormat: \
                 protocol={protocol:?}, api_format={api_format:?}. \
                 Use protocol 'openai-responses' with apiFormat 'responses'."
            ),
        ));
    }
    if is_anthropic && api_format == "responses" {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!(
                "Model '{model_name}' has conflicting protocol/apiFormat: \
                 protocol={protocol:?}, api_format={api_format:?}. \
                 Anthropic Messages does not support apiFormat 'responses'."
            ),
        ));
    }
    if is_anthropic {
        return Ok(Protocol::AnthropicMessages);
    }
    if is_responses {
        return Ok(Protocol::OpenAiResponses);
    }
    if is_chat_completions {
        return Ok(Protocol::OpenAiChatCompletions);
    }
    Err(FastApiError::detail(
        StatusCode::BAD_REQUEST,
        format!(
            "Model '{model_name}' has an unsupported or ambiguous protocol/apiFormat \
             configuration: protocol={protocol:?}, api_format={api_format:?}. \
             Please update the Model CRD: use protocol 'openai-responses' with \
             apiFormat 'responses' for OpenAI Responses, protocol 'openai' with \
             apiFormat 'chat/completions' for OpenAI Chat Completions, or protocol \
             'claude'/'anthropic-messages' for Anthropic Messages."
        ),
    ))
}

/// `_resolve_upstream_target`: `(endpoint path, authentication headers)`.
pub(super) fn resolve_upstream_target(
    protocol: Protocol,
    provider_api_key: &str,
) -> (String, Vec<(String, String)>) {
    if protocol == Protocol::AnthropicMessages {
        let mut headers = vec![("anthropic-version".to_string(), "2023-06-01".to_string())];
        if !provider_api_key.is_empty() {
            headers.push(("x-api-key".to_string(), provider_api_key.to_string()));
        }
        return ("/v1/messages".to_string(), headers);
    }
    let mut headers = Vec::new();
    if !provider_api_key.is_empty() {
        headers.push((
            "Authorization".to_string(),
            format!("Bearer {provider_api_key}"),
        ));
    }
    let endpoint = if protocol == Protocol::OpenAiResponses {
        "/responses"
    } else {
        "/chat/completions"
    };
    (endpoint.to_string(), headers)
}

/// `_join_upstream_url`: append an endpoint path without duplicating an
/// existing trailing path segment.
pub(super) fn join_upstream_url(base_url: &str, endpoint_path: &str) -> String {
    let trimmed = base_url.trim();
    let (scheme, remainder) = trimmed
        .split_once("://")
        .map_or(("", trimmed), |(scheme, rest)| (scheme, rest));
    let (authority, path) = remainder.find('/').map_or((remainder, ""), |index| {
        (&remainder[..index], &remainder[index..])
    });
    let base_segments: Vec<&str> = path.split('/').filter(|seg| !seg.is_empty()).collect();
    let endpoint_segments: Vec<&str> = endpoint_path
        .trim()
        .split('/')
        .filter(|seg| !seg.is_empty())
        .collect();
    let max_overlap = base_segments.len().min(endpoint_segments.len());
    let overlap = (1..=max_overlap)
        .rev()
        .find(|&size| base_segments[base_segments.len() - size..] == endpoint_segments[..size])
        .unwrap_or(0);
    let mut segments = base_segments;
    segments.extend_from_slice(&endpoint_segments[overlap..]);
    let joined = segments.join("/");
    if joined.is_empty() {
        format!("{scheme}://{authority}")
    } else {
        format!("{scheme}://{authority}/{joined}")
    }
}

/// `_validate_model_access`.
pub(super) async fn validate_model_access(
    state: &ModelLookup<'_>,
    user: &UserRow,
    model_type: &str,
    namespace: &str,
    resource_user_id: i64,
) -> Result<(), FastApiError> {
    if !super::SUPPORTED_MODEL_TYPES.contains(&model_type) {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Unsupported cloud model type: {model_type}"),
        ));
    }
    let current_user_id = i64::from(user.id);
    let allowed = match model_type {
        "user" => namespace == "default" && resource_user_id == current_user_id,
        "public" => namespace == "default" && resource_user_id == 0,
        _ => {
            namespace != "default"
                && user_groups(state, user)
                    .await?
                    .iter()
                    .any(|group| group == namespace)
        }
    };
    if !allowed {
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            "Cloud model access denied",
        ));
    }
    Ok(())
}

/// Whether the resolved Model row is visible to the requesting user.
///
/// `_validate_model_access` only proves the requested identity shape (public
/// models live in `default` with owner `0`, and so on); the public
/// `allowedUsers` whitelist is stored on the row and must gate the gateway too.
pub(super) fn model_row_access_allowed(
    model_type: &str,
    model_json: &brz_json::OpaqueJson,
    user_name: &str,
) -> bool {
    model_type != "public"
        || wegent_access::public_models::allowed_for_user_name(model_json, Some(user_name))
}

/// `get_user_groups` for the group-model access check.
async fn user_groups(state: &ModelLookup<'_>, user: &UserRow) -> Result<Vec<String>, FastApiError> {
    crate::permissions::user_groups(
        state.mysql,
        &state.entity_resolvers.for_execution(),
        state.redis,
        i64::from(user.id),
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, "LLM proxy group membership resolution failed");
        FastApiError::unhandled()
    })
}

/// `str(env.get("api_key") or "")`: an absent or `null` key renders empty.
fn string_field(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

/// `env.get(key, default)`: the default applies only when the key is absent, so
/// an explicit `null` or empty value reaches the proxy's incompleteness check
/// instead of substituting the default endpoint.
fn string_or(value: Option<&Value>, default: &str) -> String {
    match value {
        None => default.to_string(),
        Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(protocol: Option<&str>, api_format: Option<&str>) -> ModelConfig {
        ModelConfig {
            protocol: protocol.map(str::to_string),
            api_format: api_format.map(str::to_string),
            ..ModelConfig::default()
        }
    }

    #[test]
    fn selects_an_interface_without_replacing_the_model_credential() {
        let spec = json!({"modelConfig":{"env":{
            "base_url":"https://example.com/default","model_id":"primary"
        },"interfaces":{
            "anthropic-messages":{"base_url":"https://example.com/anthropic","model_id":"alias"}
        }},"protocol":"openai-responses"});
        let config = extract_and_process_model_config(&spec, 1, "user").unwrap();
        let api_key = config.api_key.clone();
        let config =
            extract_effective_model_config(&spec, 1, "user", Some("anthropic-messages")).unwrap();
        assert_eq!(config.base_url, "https://example.com/anthropic");
        assert_eq!(config.model_id, "alias");
        assert_eq!(config.api_key, api_key);
        assert_eq!(
            resolve_llm_proxy_protocol("model", &config).unwrap(),
            Protocol::AnthropicMessages
        );
        assert!(
            extract_effective_model_config(&spec, 1, "user", Some("openai-chat-completions"))
                .is_err()
        );
    }

    #[test]
    fn validates_passthrough_and_expands_headers_against_the_selected_interface() {
        let spec = json!({"protocol":"openai-chat-completions","modelConfig":{
            "env":{"model_id":"primary","DEFAULT_HEADERS":{"x-route-model":"${model_config.model_id}"}},
            "codex_request_mode":"passthrough",
            "interfaces":{"openai-responses":{"model_id":"alias"}}
        }});
        let preferred =
            extract_effective_model_config(&spec, 7, "owner", Some("openai-responses")).unwrap();
        assert!(validate_wework_model_config_options(&spec, "model", &preferred).is_ok());
        assert_eq!(
            preferred.default_headers,
            [("x-route-model".into(), "alias".into())]
        );
        let primary = extract_effective_model_config(&spec, 7, "owner", None).unwrap();
        assert!(validate_wework_model_config_options(&spec, "model", &primary).is_err());
    }

    #[test]
    fn public_model_row_access_keeps_the_allowed_users_gate() {
        let restricted = brz_json::OpaqueJson::from(json!({
            "spec": {"allowedUsersEnabled": true, "allowedUsers": ["allowed-user"]}
        }));
        assert!(model_row_access_allowed(
            "public",
            &restricted,
            "allowed-user"
        ));
        assert!(!model_row_access_allowed(
            "public",
            &restricted,
            "other-user"
        ));
        let open = brz_json::OpaqueJson::from(json!({"spec": {}}));
        assert!(model_row_access_allowed("public", &open, "other-user"));
        assert!(model_row_access_allowed("user", &restricted, "other-user"));
    }

    #[test]
    fn codex_request_mode_validation_matches_source() {
        let responses = config(Some("openai-responses"), Some("responses"));
        let standard = json!({ "modelConfig": { "codex_request_mode": "standard", "env": {} } });
        assert!(validate_wework_model_config_options(&standard, "m", &responses).is_ok());
        let passthrough =
            json!({ "modelConfig": { "codex_request_mode": "passthrough", "env": {} } });
        assert!(validate_wework_model_config_options(&passthrough, "m", &responses).is_ok());
        let chat = config(Some("openai"), Some("chat/completions"));
        assert!(validate_wework_model_config_options(&passthrough, "m", &chat).is_err());
        let invalid = json!({ "modelConfig": { "codex_request_mode": "sometimes", "env": {} } });
        assert!(validate_wework_model_config_options(&invalid, "m", &responses).is_err());
        let numeric = json!({ "modelConfig": { "codex_request_mode": 3, "env": {} } });
        assert!(validate_wework_model_config_options(&numeric, "m", &responses).is_err());
        let null = json!({ "modelConfig": { "codex_request_mode": null, "env": {} } });
        assert!(validate_wework_model_config_options(&null, "m", &responses).is_ok());
        assert!(validate_wework_model_config_options(&json!({}), "m", &responses).is_ok());
    }

    #[test]
    fn positive_token_limit_matches_the_source_parser() {
        assert_eq!(positive_token_limit(Some(&json!(128000))), Some(128000));
        assert_eq!(positive_token_limit(Some(&json!("2048"))), Some(2048));
        assert_eq!(positive_token_limit(Some(&json!(1.9))), Some(1));
        assert_eq!(positive_token_limit(Some(&json!(0))), None);
        assert_eq!(positive_token_limit(Some(&json!(-5))), None);
        assert_eq!(positive_token_limit(Some(&json!(true))), None);
        assert_eq!(positive_token_limit(Some(&Value::Null)), None);
        assert_eq!(positive_token_limit(Some(&json!([1]))), None);
        assert_eq!(positive_token_limit(None), None);
    }

    #[test]
    fn masked_api_key_is_a_credential_configuration_error() {
        assert_eq!(
            decrypt_model_api_key("***").unwrap_err().status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(decrypt_model_api_key("sk-1").unwrap(), "sk-1");
        assert_eq!(
            decrypt_model_api_key("${DEPLOYMENT_USER_API_KEY}").unwrap(),
            "${DEPLOYMENT_USER_API_KEY}"
        );
    }

    #[test]
    fn placeholders_resolve_user_and_team_context() {
        let mut config = Map::new();
        config.insert("api_key".to_string(), json!("k"));
        config.insert("base_url".to_string(), json!("https://api.example.invalid"));
        config.insert("model_id".to_string(), json!("m"));
        config.insert(
            "default_headers".to_string(),
            json!({
                "x-runtime-user": "${task_data.user.name}",
                "x-runtime-wegent-agent-name": "${task_data.team.name}",
            }),
        );
        process_value_placeholders(&mut config, 7, "alice");
        assert_eq!(
            config.get("default_headers"),
            Some(&json!({"x-runtime-user": "alice"}))
        );
    }

    #[test]
    fn processed_model_config_matches_the_source_dict_shape() {
        let spec = json!({
            "modelType": "llm",
            "protocol": "openai-responses",
            "apiFormat": null,
            "modelCapabilities": {"supportsImage": true},
            "modelConfig": {
                "env": {
                    "model": "openai",
                    "api_key": "${DEPLOYMENT_USER_API_KEY}",
                    "base_url": "https://provider.example.invalid/v1",
                    "model_id": "sample-model",
                    "thinking_config": {"reasoning": {"summary": "detailed"}},
                },
                "context_window": 1000000,
                "max_output_tokens": 128000,
            },
        });
        let config = processed_model_config(&spec, 7, "alice").unwrap();
        let object = config.as_object().unwrap();
        let keys: Vec<&str> = object.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            vec![
                "api_key",
                "base_url",
                "model_id",
                "model",
                "default_headers",
                "api_format",
                "protocol",
                "context_window",
                "max_output_tokens",
                "modelType",
                "videoConfig",
                "think_config",
                "temperature",
                "modelCapabilities",
                "_api_key_template",
            ]
        );
        assert_eq!(config["api_key"], json!("${DEPLOYMENT_USER_API_KEY}"));
        assert_eq!(config["model"], json!("openai"));
        assert_eq!(config["api_format"], json!("responses"));
        assert_eq!(config["protocol"], json!("openai-responses"));
        assert_eq!(config["modelCapabilities"], json!({"supportsImage": true}));
        assert_eq!(
            config["_api_key_template"],
            json!("${DEPLOYMENT_USER_API_KEY}")
        );
    }
}
