// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::protocol::ExecutionRequest;
use crate::server::local_model_proxy;
use serde_json::Value;

// Ordinary Claude tasks use the provider directly for native Messages. Only
// explicitly configured OpenAI interfaces need a translation route.
pub(super) fn prepare_task_route(
    request: &mut ExecutionRequest,
) -> Result<Option<local_model_proxy::HarnessTurnRoute>, String> {
    if !matches!(
        request.model_config["api_format"].as_str(),
        Some("responses" | "openai-responses" | "chat/completions" | "openai-chat-completions")
    ) {
        return Ok(None);
    }
    prepare_claude_model_proxy(request)
}

pub(crate) fn prepare_claude_model_proxy(
    request: &mut ExecutionRequest,
) -> Result<Option<local_model_proxy::HarnessTurnRoute>, String> {
    let Some(upstream) = local_model_proxy::upstream_from_model_config(&request.model_config)?
    else {
        return Ok(None);
    };
    let Some(model_config) = request.model_config.as_object_mut() else {
        return Ok(None);
    };
    let proxy = local_model_proxy::HarnessTurnRoute::messages(upstream)
        .map_err(|error| format!("Could not open Claude model proxy: {error}"))?;
    model_config.insert(
        "base_url".to_owned(),
        Value::String(proxy.base_url().to_owned()),
    );
    model_config.insert(
        "api_key".to_owned(),
        Value::String(local_model_proxy::API_KEY.to_owned()),
    );
    // The turn owns the upstream protocol. The process now talks Messages
    // to this listener, including when Wework launches through prepare_process.
    model_config.insert(
        "api_format".to_owned(),
        Value::String("messages".to_owned()),
    );
    apply_claude_proxy_environment(model_config, proxy.base_url());
    Ok(Some(proxy))
}

pub(crate) fn apply_claude_proxy_environment(
    model_config: &mut serde_json::Map<String, Value>,
    url: &str,
) {
    let env = model_config
        .entry("env".to_owned())
        .or_insert_with(|| Value::Object(Default::default()));
    if !env.is_object() {
        *env = Value::Object(Default::default());
    }
    let env = env
        .as_object_mut()
        .expect("Claude model environment should be an object");
    for (key, value) in [
        ("ANTHROPIC_API_KEY", local_model_proxy::API_KEY),
        ("ANTHROPIC_AUTH_TOKEN", local_model_proxy::API_KEY),
        ("ANTHROPIC_BASE_URL", url),
        ("CLAUDE_CODE_USE_BEDROCK", "0"),
        ("CLAUDE_CODE_USE_FOUNDRY", "0"),
        ("CLAUDE_CODE_USE_VERTEX", "0"),
    ] {
        env.insert(key.to_owned(), Value::String(value.to_owned()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn claude_task_adapts_responses_without_redirecting_native_messages() {
        let mut request = ExecutionRequest {
            model_config: json!({"api_format":"messages", "base_url":"https://provider.invalid/v1", "model_id":"upstream", "api_key":"fixture"}),
            ..ExecutionRequest::default()
        };
        assert!(prepare_task_route(&mut request).unwrap().is_none());
        assert_eq!(
            request.model_config["base_url"],
            "https://provider.invalid/v1"
        );
        request.model_config["api_format"] = json!("responses");
        let route = prepare_task_route(&mut request).unwrap().unwrap();
        assert!(prepare_task_route(&mut request).unwrap().is_none());
        let command = super::super::build_claude_command(&request, "claude");
        assert_eq!(command.envs()["ANTHROPIC_BASE_URL"], route.base_url());
        assert_eq!(
            command.envs()["ANTHROPIC_API_KEY"],
            local_model_proxy::API_KEY
        );
        assert_eq!(request.model_config["model_id"], "upstream");
    }
}
