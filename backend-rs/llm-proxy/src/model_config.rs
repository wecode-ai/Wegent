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
use serde_json::Value;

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
    let mut config = extract_model_config(spec)?;
    if let Some(interface) = interface {
        select_model_interface(spec, &mut config, interface)?;
    }
    process_placeholders(&mut config, user_id, user_name);
    Ok(config)
}

/// Resolve an explicitly selected interface on the already-authorized Model.
fn select_model_interface(
    spec: &Value,
    config: &mut ModelConfig,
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
    for (key, target) in [
        ("base_url", &mut config.base_url),
        ("model_id", &mut config.model_id),
    ] {
        if let Some(value) = endpoint.get(key) {
            *target = value
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid model interface value")
                })?
                .to_owned();
        }
    }
    config.protocol = Some(protocol.to_owned());
    config.api_format = None;
    Ok(())
}

/// `_extract_model_config`.
fn extract_model_config(spec: &Value) -> Result<ModelConfig, FastApiError> {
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
    let env_model = string_field(env.get("model")).trim().to_lowercase();

    let mut default_headers = default_headers(model_config, env);
    if let Some(custom) = env.get("custom_headers").and_then(Value::as_object) {
        for (name, value) in custom {
            let Some(value) = value.as_str() else {
                continue;
            };
            if let Some((_, previous)) = default_headers.iter_mut().find(|(key, _)| key == name) {
                *previous = value.to_owned();
            } else {
                default_headers.push((name.clone(), value.to_owned()));
            }
        }
    }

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
        protocol = match env_model.as_str() {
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

    let api_key_template = raw_api_key.contains("${").then(|| raw_api_key.clone());
    let context_window =
        positive_token_limit(model_config.and_then(|config| config.get("context_window")));
    Ok(ModelConfig {
        api_key,
        api_key_template,
        base_url,
        model_id,
        context_window,
        default_headers,
        api_format,
        protocol,
    })
}

/// `positive_token_limit`: parse a positive token count without accepting
/// booleans, matching the source's `int()` conversion.
fn positive_token_limit(value: Option<&Value>) -> Option<i64> {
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
fn process_placeholders(config: &mut ModelConfig, user_id: i64, user_name: &str) {
    if config.api_key.contains("${") {
        let sources = PlaceholderSources {
            user_id,
            user_name,
            config,
        };
        let processed = sources.replace(&config.api_key.clone());
        // The source only assigns a truthy replacement.
        if !processed.is_empty() {
            config.api_key = processed;
        }
    }
    if config.default_headers.is_empty() {
        return;
    }
    let processed: Vec<(String, String)> = {
        let sources = PlaceholderSources {
            user_id,
            user_name,
            config,
        };
        config
            .default_headers
            .iter()
            .map(|(name, value)| (name.clone(), sources.replace(value)))
            .collect()
    };
    // `strip_empty_wegent_headers` then `encode_wegent_header_values`.
    config.default_headers = processed
        .into_iter()
        .filter(|(name, value)| {
            !(name.to_lowercase().contains(WEGENT_IDENTITY_HEADER_MARKER)
                && value.trim().is_empty())
        })
        .map(|(name, value)| {
            if name.to_lowercase().contains(WEGENT_IDENTITY_HEADER_MARKER) {
                (name, encode_wegent_header_value(&value))
            } else {
                (name, value)
            }
        })
        .collect();
}

/// The `data_sources` map used by `replace_placeholders_with_sources`.
struct PlaceholderSources<'a> {
    user_id: i64,
    user_name: &'a str,
    config: &'a ModelConfig,
}

impl PlaceholderSources<'_> {
    /// `replace_placeholders_with_sources`.
    fn replace(&self, template: &str) -> String {
        let mut result = String::with_capacity(template.len());
        let mut rest = template;
        while let Some(start) = rest.find("${") {
            result.push_str(&rest[..start]);
            let after = &rest[start + 2..];
            let Some(end) = after.find('}') else {
                result.push_str(&rest[start..]);
                return result;
            };
            result.push_str(&self.resolve(&after[..end]));
            rest = &after[end + 1..];
        }
        result.push_str(rest);
        result
    }

    /// `resolve_value_from_source` over the fixed source set.
    fn resolve(&self, spec: &str) -> String {
        let (source, path) = spec.split_once('.').unwrap_or(("agent_config", spec));
        let user_name = self.user_name;
        match source {
            "user" => match path {
                "id" => self.user_id.to_string(),
                "name" | "user_name" => user_name.to_string(),
                _ => String::new(),
            },
            "model_config" => match path {
                "api_key" => self.config.api_key.clone(),
                "base_url" => self.config.base_url.clone(),
                "model_id" => self.config.model_id.clone(),
                _ => String::new(),
            },
            // `task_data.user.*` is populated from the caller context; the proxy
            // path has no Team context, so nested Team fields resolve empty.
            "task_data" => match path {
                "user.id" => self.user_id.to_string(),
                "user.name" | "user.user_name" => user_name.to_string(),
                _ => String::new(),
            },
            "env" => self
                .config
                .default_headers
                .iter()
                .find(|(name, _)| name == path)
                .map(|(_, value)| value.clone())
                .unwrap_or_default(),
            // `agent_config` is empty on the proxy path.
            _ => String::new(),
        }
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
        let mut config = extract_model_config(&spec).unwrap();
        let api_key = config.api_key.clone();
        select_model_interface(&spec, &mut config, "anthropic-messages").unwrap();
        assert_eq!(config.base_url, "https://example.com/anthropic");
        assert_eq!(config.model_id, "alias");
        assert_eq!(config.api_key, api_key);
        assert_eq!(
            resolve_llm_proxy_protocol("model", &config).unwrap(),
            Protocol::AnthropicMessages
        );
        assert!(select_model_interface(&spec, &mut config, "openai-chat-completions").is_err());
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
        let mut config = config(None, None);
        config.api_key = "k".to_string();
        config.base_url = "https://api.example.invalid".to_string();
        config.model_id = "m".to_string();
        config.default_headers = vec![
            (
                "x-runtime-user".to_string(),
                "${task_data.user.name}".to_string(),
            ),
            (
                "x-runtime-wegent-agent-name".to_string(),
                "${task_data.team.name}".to_string(),
            ),
        ];
        process_placeholders(&mut config, 7, "alice");
        assert_eq!(
            config.default_headers,
            vec![("x-runtime-user".to_string(), "alice".to_string())]
        );
    }
}
