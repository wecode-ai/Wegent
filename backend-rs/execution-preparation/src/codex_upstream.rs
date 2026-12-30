// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Provider transport and request policy for an authorized Codex Model CRD.

use brz_http_server::StatusCode;
use serde_json::{Map, Value};
use wegent_http_compat::FastApiError;

pub fn text<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| {
        value[*key]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    })
}

fn upstream_format<'a>(spec: &'a Value, full: &'a Map<String, Value>) -> &'a str {
    let config = &spec["modelConfig"];
    let env = &config["env"];
    let field = |key: &str| {
        full.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    // Explicit upstream overrides win. An env-only format precedes inference from model.
    let explicit = text(env, &["upstream_api_format", "upstreamApiFormat"])
        .or_else(|| text(spec, &["apiFormat"]))
        .or_else(|| text(config, &["apiFormat"]))
        .or_else(|| text(spec, &["protocol"]))
        .or_else(|| text(config, &["protocol"]))
        .or_else(|| text(env, &["api_format", "apiFormat"]))
        .or_else(|| field("api_format"))
        .or_else(|| field("protocol"))
        .or_else(|| {
            field("model").filter(|value| matches!(*value, "openai" | "claude" | "anthropic"))
        });
    match explicit {
        Some("anthropic" | "claude" | "messages" | "anthropic-messages") => "anthropic-messages",
        Some("openai" | "chat/completions" | "chat_completions" | "openai-chat-completions") => {
            "openai-chat-completions"
        }
        Some("responses" | "openai-responses") => "openai-responses",
        Some(format) => format,
        None => "openai-responses",
    }
}

/// Preserve explicit provider endpoints. Anthropic's default base URL lacks the
/// version segment, whereas compatible deployments can already include it.
pub fn upstream_options(
    spec: &Value,
    full: &Map<String, Value>,
) -> Result<Map<String, Value>, FastApiError> {
    let upstream = upstream_format(spec, full);
    let mut options = wework_model_config_options(spec, upstream)?;
    options.insert("upstream_api_format".into(), Value::from(upstream));
    let config = &spec["modelConfig"];
    let env = &config["env"];
    let endpoints = ["responses_url", "responsesUrl", "request_url", "requestUrl"];
    if let Some(key) = endpoints.iter().find(|key| text(env, &[key]).is_some()) {
        options.insert((*key).into(), env[*key].clone());
    } else if let Some(url) = text(config, &endpoints) {
        options.insert("responses_url".into(), Value::from(url));
    } else if upstream == "anthropic-messages"
        && let Some(base) = full
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        let base = base.trim_end_matches('/');
        let root = base.strip_suffix("/v1").unwrap_or(base);
        options.insert(
            "responses_url".into(),
            Value::from(format!("{root}/v1/messages")),
        );
    }
    Ok(options)
}

/// `wework_model_config_options`: reasoning and request-policy fields derived
/// from the Model CRD's `modelConfig`.
pub fn wework_model_config_options(
    spec: &Value,
    upstream_api_format: &str,
) -> Result<Map<String, Value>, FastApiError> {
    let model_config = spec.get("modelConfig").unwrap_or(&Value::Null);
    let env = model_config.get("env").unwrap_or(&Value::Null);
    // The deployed gateway config carries these two defaults; the CRD or a
    // standard/passthrough request mode may override them below.
    let mut options = Map::new();
    options.insert("native_tool_search".to_string(), Value::Bool(false));
    options.insert("native_namespace_tools".to_string(), Value::Bool(false));
    let thinking = env
        .get("thinking_config")
        .filter(|value| crate::json_compat::python_truthy(value))
        .or_else(|| env.get("thinkingConfig"));
    if let Some(reasoning) = thinking
        .and_then(|thinking| thinking.get("reasoning"))
        .filter(|value| value.is_object())
        .and_then(Value::as_object)
    {
        let mut safe = Map::new();
        for (key, allowed) in [
            (
                "effort",
                &[
                    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
                ][..],
            ),
            ("summary", &["auto", "concise", "detailed"][..]),
        ] {
            if let Some(value) = reasoning.get(key).and_then(Value::as_str) {
                let normalized = value.trim().to_lowercase();
                if allowed.contains(&normalized.as_str()) {
                    safe.insert(key.to_string(), Value::String(normalized));
                }
            }
        }
        if !safe.is_empty() {
            options.insert("reasoning".to_string(), Value::Object(safe));
        }
    }
    let mode = model_config
        .get("codex_request_mode")
        .and_then(Value::as_str);
    if let Some(mode) = mode {
        if !["auto", "standard", "passthrough"].contains(&mode) {
            return Err(FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "codex_request_mode must be auto, standard or passthrough",
            ));
        }
        if mode == "passthrough" && upstream_api_format != "openai-responses" {
            return Err(FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "Codex passthrough requires an OpenAI Responses model",
            ));
        }
        options.insert(
            "codex_request_mode".to_string(),
            Value::String(mode.to_string()),
        );
    }
    for (key, alias) in [
        ("native_tool_search", "nativeToolSearch"),
        ("native_namespace_tools", "nativeNamespaceTools"),
    ] {
        for source in [model_config, env] {
            if let Some(Value::Bool(value)) = source.get(key).or_else(|| source.get(alias)) {
                options.insert(key.to_string(), Value::Bool(*value));
                break;
            }
        }
        if let Some(mode) = mode.filter(|mode| matches!(*mode, "standard" | "passthrough")) {
            options.insert(key.to_string(), Value::Bool(mode == "passthrough"));
        }
    }
    Ok(options)
}
