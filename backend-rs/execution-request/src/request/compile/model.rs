// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

/// Both the flat config and the Bot config resolve the selected model.
/// Detached REST execution checks only namespaces with matching candidates.
pub(super) async fn selected_model(
    state: &RequestServices,
    device: bool,
    input: &BuildExecutionRequestInput<'_>,
    name: &str,
    bot_spec: &Value,
    override_name: Option<&str>,
) -> Result<Option<KindRow>, ModelResolutionError> {
    let (mysql, resolvers, redis) = (&state.mysql, &state.entity_resolvers, state.redis.as_ref());
    if device
        && (override_name.is_some_and(|s| !s.is_empty())
            || crate::resolution::fixed_cloud_binding(bot_spec).is_none())
    {
        crate::resolution::check_model_override(
            mysql,
            resolvers,
            redis,
            input.user_id,
            bot_spec,
            &input.bot.name,
            override_name,
        )
        .await?;
        return crate::resolution::resolve_scan_model(mysql, resolvers, redis, input.user_id, name)
            .await;
    }
    resolve_model_for_bot_with_override(
        mysql,
        resolvers,
        redis,
        input.user_id,
        name,
        bot_spec,
        &input.bot.name,
        override_name,
    )
    .await
}

/// Keep a fixed policy's authorized snapshot for the subsequent Bot config.
pub(super) async fn flat_config(
    state: &RequestServices,
    device: bool,
    input: &BuildExecutionRequestInput<'_>,
    model_name: &str,
    bot_spec: &Value,
    override_model_name: Option<&str>,
) -> Result<(serde_json::Map<String, Value>, Option<Value>), FastApiError> {
    let mut fixed_spec = None;
    let config = match selected_model(
        state,
        device,
        input,
        model_name,
        bot_spec,
        override_model_name,
    )
    .await
    .map_err(|error| compilation_model_error(input, "resolve_model", error))?
    {
        Some(mut model) => {
            let spec = model
                .json
                .0
                .get_mut("spec")
                .map(Value::take)
                .unwrap_or(Value::Null);
            let mut config = extract_model_config(&spec).map_err(|error| {
                tracing::error!(
                    %error,
                    task_id = input.task_id,
                    subtask_id = input.assistant_subtask_id,
                    request_id = input.request_id,
                    model_name = %model.name,
                    "failed to extract the model config"
                );
                FastApiError::internal()
            })?;
            if override_model_name.is_none_or(str::is_empty)
                && crate::resolution::fixed_cloud_binding(bot_spec).is_some()
            {
                if bot_spec["model_policy"]["model"]["runtime"] == "codex" {
                    apply_fixed_codex_config(&mut config, &spec)?;
                }
                fixed_spec = Some(spec);
            }
            config.insert("model_name".into(), Value::String(model.name.clone()));
            if crate::model_config::media_model_type(&config["modelType"]) == Some("video") {
                config.insert("model_owner_id".into(), Value::from(model.user_id));
            }
            config.insert(
                "model_namespace".into(),
                Value::String(model.namespace.clone()),
            );
            config
        }
        // `_resolve_model_for_bot` returned no Model for the bot's modelRef.
        None => {
            tracing::warn!(
                task_id = input.task_id,
                subtask_id = input.assistant_subtask_id,
                request_id = input.request_id,
                step = "resolve_model",
                reason = "model_not_found",
                "execution request model lookup failed"
            );
            return Err(flat_model_config_error(Some(model_name), &input.bot.name));
        }
    };
    Ok((config, fixed_spec))
}

// The provider still receives its upstream model ID. Codex selects capabilities
// by the catalog slug, including when the turn disallows tools.
fn apply_fixed_codex_config(
    config: &mut serde_json::Map<String, Value>,
    spec: &Value,
) -> Result<(), FastApiError> {
    let options = wegent_execution_preparation::codex_upstream::upstream_options(spec, config)?;
    config.extend(options);
    if let Some(id) = wegent_execution_preparation::codex_catalog::catalog_model_id_from_spec(spec)
    {
        config.insert("codex_catalog_model_id".into(), Value::String(id));
        config.insert("codex_responses_compat_proxy".into(), Value::Bool(true));
    }
    Ok(())
}

#[test]
fn fixed_codex_preserves_upstream_id_and_selects_its_capabilities() {
    let spec = serde_json::json!({"modelConfig":{"env":{
        "model":"openai", "model_id":"business-deepseek-v4.1-flash"
    }}});
    let mut config = extract_model_config(&spec).unwrap();
    apply_fixed_codex_config(&mut config, &spec).unwrap();
    assert_eq!(config["model_id"], "business-deepseek-v4.1-flash");
    assert_eq!(
        config["codex_catalog_model_id"],
        "wework-deepseek-v4-1-flash"
    );
    assert_eq!(config["codex_responses_compat_proxy"], true);
}

#[test]
fn fixed_codex_routes_native_messages_without_a_catalog_entry() {
    let spec = serde_json::json!({"modelConfig":{
        "env":{"model":"claude","model_id":"private-claude","base_url":"https://api.anthropic.com/"},
        "native_tool_search":true,"native_namespace_tools":true
    }});
    let mut config = extract_model_config(&spec).unwrap();
    apply_fixed_codex_config(&mut config, &spec).unwrap();
    assert_eq!(
        config.get("upstream_api_format"),
        Some(&Value::from("anthropic-messages"))
    );
    assert_eq!(
        config["responses_url"],
        "https://api.anthropic.com/v1/messages"
    );
    assert_eq!(config["native_tool_search"], true);
    assert_eq!(config["native_namespace_tools"], true);
}

#[test]
fn fixed_codex_preserves_responses_request_policy() {
    let spec = serde_json::json!({"protocol":"openai-responses","modelConfig":{
        "env":{"model":"openai","model_id":"custom","nativeToolSearch":false},
        "codex_request_mode":"passthrough", "native_namespace_tools":false
    }});
    let mut config = extract_model_config(&spec).unwrap();
    apply_fixed_codex_config(&mut config, &spec).unwrap();
    assert_eq!(
        config.get("codex_request_mode"),
        Some(&Value::from("passthrough"))
    );
    assert_eq!(config["native_tool_search"], true);
    assert_eq!(config["native_namespace_tools"], true);
}
