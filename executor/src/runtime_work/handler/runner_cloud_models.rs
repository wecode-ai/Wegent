//! Cloud models use the current user's gateway, independently of native accounts.
use super::*;

const GATEWAY_PATH: &str = "/api/runtime-work/llm-responses-proxy";

/// Restored Codex stand-in gateway credentials connect directly to the verified
/// backend; clear saved transport proxy settings before installing a bearer.
fn clear_cloud_gateway_proxy(model_config: &mut Value) {
    let Some(object) = model_config.as_object_mut() else {
        return;
    };
    for key in ["proxy", "proxy_url", "proxyUrl"] {
        object.remove(key);
    }
    for runtime_key in ["runtime_config", "runtimeConfig"] {
        if let Some(codex) = object
            .get_mut(runtime_key)
            .and_then(|runtime| runtime.get_mut("codex"))
            .and_then(Value::as_object_mut)
        {
            for key in ["use_proxy", "proxy_configured"] {
                if codex.contains_key(key) {
                    codex.insert(key.to_owned(), Value::Bool(false));
                }
            }
        }
    }
}

fn has_saved_proxy(model_config: &Value) -> bool {
    ["proxy", "proxy_url", "proxyUrl"]
        .iter()
        .any(|key| !model_config[*key].is_null())
}

fn is_claude_cloud_request(request: &ExecutionRequest) -> bool {
    match request.resolved_agent_kind() {
        crate::protocol::AgentKind::ClaudeCode => return true,
        crate::protocol::AgentKind::CodeX => return false,
        _ => {}
    }
    let config = &request.model_config;
    config
        .pointer("/runtime_config/codex/configured")
        .and_then(Value::as_bool)
        != Some(true)
        && config
            .pointer("/runtime_config/codex/use_user_config")
            .is_none()
        && config.get("codex_responses_compat_proxy").is_none()
        && config.get("codex_catalog_model_id").is_none()
}

pub(super) fn restore_stand_in_gateway_credential(
    request: &mut ExecutionRequest,
    connection: &ConnectionConfig,
) {
    let config = &request.model_config;
    if config["wework_model_kind"] != "cloud"
        || config.get("api_key").is_some()
        || request.project_group_execution()
        || connection.auth_token.trim().is_empty()
        || ["responses_url", "responsesUrl", "request_url", "requestUrl"]
            .iter()
            .any(|key| !config[*key].is_null())
    {
        return;
    }
    let Some(origin) = request.extra.get("origin") else {
        return;
    };
    let Some(owner) = connection.authenticated_user_id.filter(|id| *id > 0) else {
        return;
    };
    let issue_origin =
        crate::task_runtime::personal_stand_in::supports_issue_role_delegation(origin);
    let supported_origin = matches!(
        origin["type"].as_str(),
        Some("stand_in_identity" | "stand_in_task")
    ) || issue_origin;
    if !supported_origin
        || origin["userId"] != owner
        || request.extra.get("user_id") != Some(&json!(owner))
    {
        return;
    }
    let Ok(gateway) =
        crate::agents::runtime_capabilities::api_url(&connection.backend_url, GATEWAY_PATH)
    else {
        return;
    };
    let rebind_gateway = config["base_url"] != gateway;
    if rebind_gateway {
        use super::turns::ControlAccountScope;
        let origin_scope = ControlAccountScope::new(owner);
        if !issue_origin
            || !super::stand_in_task_results::is_stand_in_result_command(
                request
                    .extra
                    .get("runtime_command_id")
                    .unwrap_or(&Value::Null),
            )
            || origin_scope.is_none()
            || origin_scope != ControlAccountScope::from_connection(connection)
        {
            return;
        }
    }
    let Some(selection) = request
        .extra
        .get("modelSelection")
        .or_else(|| request.extra.get("model_selection"))
    else {
        return;
    };
    let options = &selection["options"];
    let Some(model_type @ ("public" | "user" | "group")) = selection["modelType"].as_str() else {
        return;
    };
    let Some(namespace) = options["weworkCloudModelNamespace"]
        .as_str()
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    let resource_owner = &options["weworkCloudModelResourceUserId"];
    let Some(resource_owner) = resource_owner
        .as_u64()
        .or_else(|| resource_owner.as_str()?.parse().ok())
    else {
        return;
    };
    let antigravity = options["providerInstanceId"] == "antigravity"
        && config["upstream_api_format"] == "openai-chat-completions";
    let name = if antigravity {
        &options["weworkAntigravityModel"]
    } else {
        &selection["modelName"]
    };
    if *name != config["model_id"] {
        return;
    }
    let claude = is_claude_cloud_request(request);
    if claude && has_saved_proxy(config) {
        // Claude cloud turns restore gateway credentials in prepare_claude_cloud_model_route
        // and forward through the local harness proxy using the saved transport proxy.
        return;
    }
    let mut headers =
        cloud_gateway_headers(model_type, namespace, resource_owner.to_string(), claude);
    if antigravity {
        headers["X-Wegent-Upstream-Header-wecode-executor"] = json!("antigravity");
    }
    if let Some(interface) = config["wework_model_interface"].as_str() {
        headers["X-Wegent-Model-Interface"] = json!(interface);
    }
    if rebind_gateway {
        // A saved result profile can carry the backend compiler's gateway address.
        // Rebind it to the task's verified backend before installing its bearer.
        crate::agents::bind_backend_model_gateway(request, &connection.backend_url);
        if request.model_config["base_url"] != gateway {
            return;
        }
    }
    if !claude {
        clear_cloud_gateway_proxy(&mut request.model_config);
    }
    request.model_config["default_headers"] = headers;
    request.model_config["api_key"] = json!(connection.auth_token);
}

/// Build only a model profile. The transport authenticates the account,
/// and the gateway resolves the selected resource under that account.
pub(super) fn personal_codex_profile(
    binding: &crate::agents::model_gateway::GatewayBinding,
    selection: &Value,
) -> Option<Value> {
    let options = &selection["options"];
    let kind @ ("public" | "user" | "group") = selection["modelType"].as_str()? else {
        return None;
    };
    let name = selection["modelName"].as_str()?.trim();
    if name.is_empty() || !options["runnerModelProvider"].is_null() {
        return None;
    }
    let namespace = options["weworkCloudModelNamespace"].as_str()?.trim();
    if namespace.is_empty() {
        return None;
    }
    let owner = &options["weworkCloudModelResourceUserId"];
    let owner = owner.as_u64().or_else(|| owner.as_str()?.parse().ok())?;
    let interface = options["weworkCloudModelInterfaces"]
        .as_str()
        .is_some_and(|values| {
            values
                .split(',')
                .any(|value| value.trim() == "openai-responses")
        })
        .then_some("openai-responses");
    let protocol = interface
        .or_else(|| options["weworkCloudModelUpstreamApiFormat"].as_str())
        .or_else(|| binding.assigned_protocol(name))?;
    let base =
        crate::agents::runtime_capabilities::api_url(binding.backend(), GATEWAY_PATH).ok()?;
    let mut config = json!({
        "model":"openai", "model_id":name, "wework_model_kind":"cloud",
        "api_format":"responses","protocol":"openai-responses","upstream_api_format":protocol,
        "base_url":base, "default_headers":cloud_gateway_headers(kind,namespace,owner.to_string(),false),
        "codex_catalog_model_id":"wework-gpt-5.6-sol",
        "codex_responses_compat_proxy":true, "tool_profile":"function",
        "runtime_config":{"codex":{"use_user_config":false,"configured":true}}
    });
    if let Some(interface) = interface {
        config["wework_model_interface"] = json!(interface);
        config["default_headers"]["X-Wegent-Model-Interface"] = json!(interface);
    }
    super::creation::cloud_options::apply(&mut config, options, "codex").ok()?;
    Some(config)
}

fn cloud_gateway_headers(
    model_type: &str,
    namespace: &str,
    resource_owner: String,
    claude: bool,
) -> Value {
    json!({
        "X-Wegent-Model-Type": model_type,
        "X-Wegent-Model-Namespace": namespace,
        "X-Wegent-Model-User-Id": resource_owner,
        "X-Wegent-Upstream-Header-wecode-executor": if claude {"claude"} else {"codex"},
        "X-Wegent-Upstream-Header-wecode-source": "wegent-local",
    })
}

pub(super) struct StandInCloudCatalog {
    connection: ConnectionConfig,
    models: Vec<Value>,
}

impl StandInCloudCatalog {
    pub(super) fn preferred_model(&self) -> Option<Value> {
        select_default_cloud_codex_model(&self.models)
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn active_backend_connection(&self) -> Option<ConnectionConfig> {
        self.backend_connection_snapshot()
            .ok()
            .flatten()
            .filter(|value| !value.backend_url.is_empty() && !value.auth_token.is_empty())
    }

    pub(super) async fn stand_in_cloud_catalog(&self) -> Option<StandInCloudCatalog> {
        let connection = self.active_backend_connection()?;
        let models = fetch_cloud_models(&connection).await.ok()?;
        Some(StandInCloudCatalog { connection, models })
    }

    /// Resolve the protected Provider model against the current Backend catalog.
    pub(super) async fn protected_runner_model_upstream(
        &self,
        runner: &str,
        cloud_reference: &Value,
        owner: i64,
        saved_account: Option<ConnectionConfig>,
    ) -> Result<local_model_proxy::LocalModelProxyUpstream, AppIpcError> {
        let connection = self
            .backend_connection_snapshot()?
            .filter(|value| !value.backend_url.is_empty() && !value.auth_token.is_empty())
            .ok_or_else(|| cloud_error("Connect to the cloud before using a cloud model"))?;
        if saved_account.is_some_and(|saved| saved != connection) {
            return Err(cloud_error("The cloud model connection changed"));
        }
        if self.connected_runtime_user(&connection).await.ok() != Some(owner) {
            return Err(cloud_error(
                "The cloud model account no longer matches the task owner",
            ));
        }
        let models = fetch_cloud_models(&connection).await?;
        if self.backend_connection_snapshot()?.as_ref() != Some(&connection) {
            return Err(cloud_error("The cloud model connection changed"));
        }
        let model = authorized_cloud_model(cloud_reference, &models)?;
        let config = cloud_model_gateway_config(
            cloud_reference,
            model,
            &connection.backend_url,
            &connection.auth_token,
            runner,
        )?;
        local_model_proxy::upstream_from_model_config(&config)
            .map_err(|_| cloud_error("Invalid authorized cloud model configuration"))?
            .ok_or_else(|| cloud_error("The authorized cloud model has no gateway"))
    }

    pub(super) async fn materialize_runner_cloud_models(
        &self,
        payload: &mut Value,
    ) -> Result<(), AppIpcError> {
        self.materialize_runner_cloud_models_from(payload, None)
            .await
    }

    pub(super) async fn materialize_runner_cloud_models_from(
        &self,
        payload: &mut Value,
        catalog: Option<&StandInCloudCatalog>,
    ) -> Result<(), AppIpcError> {
        self.materialize_local_runner_models(payload)?;
        if !has_cloud_routing(payload) {
            return Ok(());
        }
        let connection = self
            .backend_connection_snapshot()?
            .filter(|value| !value.backend_url.is_empty() && !value.auth_token.is_empty())
            .ok_or_else(|| cloud_error("Connect to the cloud before using a cloud model"))?;
        let models;
        let models = if let Some(catalog) = catalog {
            if catalog.connection.backend_url != connection.backend_url
                || catalog.connection.auth_token != connection.auth_token
            {
                return Err(cloud_error("Cloud model authorization changed"));
            }
            &catalog.models
        } else {
            models = fetch_cloud_models(&connection).await?;
            &models
        };
        materialize_cloud_payload(
            payload,
            models,
            &connection.backend_url,
            &connection.auth_token,
        )
    }
}

pub(super) async fn fetch_cloud_models(
    connection: &ConnectionConfig,
) -> Result<Vec<Value>, AppIpcError> {
    let response = crate::agents::backend_url::backend_http_client()
        .map_err(|_| cloud_error("Cannot configure the backend connection"))?
        .get(
            crate::agents::runtime_capabilities::api_url(
                &connection.backend_url,
                "/api/models/unified",
            )
            .map_err(|_| cloud_error("Invalid backend API URL"))?,
        )
        .query(&[
            ("scope", "all"),
            ("include_config", "false"),
            ("model_category_type", "llm"),
            ("client_origin", "wework"),
        ])
        .bearer_auth(&connection.auth_token)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| cloud_error("Cannot load the authorized cloud model catalog"))?;
    if !response.status().is_success() {
        return Err(cloud_error(
            "Cloud model access failed; check your connection and permissions",
        ));
    }
    let catalog: Value = response
        .json()
        .await
        .map_err(|_| cloud_error("Cloud model catalog response is invalid"))?;
    catalog["data"]
        .as_array()
        .cloned()
        .ok_or_else(|| cloud_error("Cloud model catalog response is invalid"))
}

pub(super) fn select_default_cloud_codex_model(models: &[Value]) -> Option<Value> {
    models
        .iter()
        .enumerate()
        .filter_map(|(index, model)| {
            let name = model["name"].as_str().filter(|v| !v.trim().is_empty())?;
            let model_type = model["type"].as_str()?;
            let tier_rank: u8 = match model_type {
                "user" => 0,
                "group" => 1,
                "public" => 2,
                _ => return None,
            };
            let namespace = model["namespace"]
                .as_str()
                .filter(|v| !v.trim().is_empty())?;
            let owner = model["resourceUserId"].as_u64()?;
            if model["isActive"] == false || model["compatibilityDisabled"] == true {
                return None;
            }
            let protocol_rank: u8 = match cloud_protocol(model)? {
                "openai-responses" => 0,
                "openai-chat-completions" => 1,
                "anthropic-messages" => 2,
                _ => return None,
            };
            Some((
                (tier_rank, protocol_rank, index),
                json!({
                    "runtime": "codex",
                    "provider": "cloud_gateway",
                    "model_id": name,
                    "source": "cloud",
                    "cloud_model": {
                        "name": name,
                        "type": model_type,
                        "namespace": namespace,
                        "resource_user_id": owner,
                    }
                }),
            ))
        })
        .min_by_key(|(rank, _)| *rank)
        .map(|(_, selected)| selected)
}

pub(super) const MISSING_SELECTION: &str =
    "The selected cloud model is unavailable or no longer authorized";

fn cloud_error(message: &str) -> AppIpcError {
    AppIpcError::new("RUNNER_MODEL_UNAVAILABLE", message)
}

fn has_cloud_routing(payload: &Value) -> bool {
    payload
        .pointer("/runnerRouting/model/source")
        .and_then(Value::as_str)
        == Some("cloud")
        || payload["memberRuntimeProfiles"]
            .as_array()
            .is_some_and(|profiles| {
                profiles.iter().any(|profile| {
                    has_cloud_routing(&profile["runtimePayload"])
                        || profile["modelRuntimeProfiles"]
                            .as_array()
                            .is_some_and(|variants| {
                                variants
                                    .iter()
                                    .any(|variant| has_cloud_routing(&variant["runtimePayload"]))
                            })
                })
            })
}

fn cloud_protocol(model: &Value) -> Option<&'static str> {
    let family = model
        .pointer("/runtime/family")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let protocol = model
        .pointer("/config/protocol")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let api_format = model
        .pointer("/config/apiFormat")
        .or_else(|| model.pointer("/config/api_format"))
        .or_else(|| model.pointer("/config/wire_api"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if family.ends_with(".anthropic-messages")
        || family == "claude"
        || ["claude", "anthropic-messages"].contains(&protocol.as_str())
    {
        Some("anthropic-messages")
    } else if family.ends_with(".openai-responses")
        || protocol == "openai-responses"
        || api_format == "responses"
    {
        Some("openai-responses")
    } else if family == "openai"
        || family.ends_with(".openai-chat-completions")
        || ["openai", "openai-chat-completions"].contains(&protocol.as_str())
        || api_format == "chat/completions"
    {
        Some("openai-chat-completions")
    } else {
        None
    }
}

fn cloud_catalog_model_id(model: &Value) -> String {
    [
        "/config/codex_catalog_model_id",
        "/config/codexCatalogModelId",
    ]
    .iter()
    .find_map(|path| {
        model
            .pointer(path)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    })
    .or_else(|| {
        let model_id = [
            "/modelId",
            "/config/model_id",
            "/config/modelId",
            "/config/model",
        ]
        .iter()
        .find_map(|path| {
            model
                .pointer(path)
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
        })
        .or_else(|| model["name"].as_str())?;
        crate::server::codex_model_catalog::catalog_model_id_for_upstream(model_id)
    })
    .unwrap_or_else(|| "wework-gpt-6.1-sol".to_owned())
}

fn authorized_cloud_model<'a>(
    reference: &Value,
    models: &'a [Value],
) -> Result<&'a Value, AppIpcError> {
    // Missing JSON fields must never match a partially populated catalog entry.
    let reference_string = |key| {
        reference[key]
            .as_str()
            .filter(|value| !value.trim().is_empty())
    };
    let name = reference_string("name");
    let model_type =
        reference_string("type").filter(|value| matches!(*value, "public" | "user" | "group"));
    let namespace = reference_string("namespace");
    let owner = reference["resource_user_id"].as_u64();
    let (Some(name), Some(model_type), Some(namespace), Some(owner)) =
        (name, model_type, namespace, owner)
    else {
        return Err(cloud_error("Invalid cloud model reference"));
    };
    models
        .iter()
        .find(|model| {
            model["name"] == name
                && model["type"] == model_type
                && model["namespace"] == namespace
                && model["resourceUserId"].as_u64() == Some(owner)
                && model["isActive"] != false
                && model["compatibilityDisabled"] != true
        })
        .ok_or_else(|| cloud_error(MISSING_SELECTION))
}

fn cloud_model_gateway_config(
    reference: &Value,
    model: &Value,
    backend_url: &str,
    token: &str,
    executor: &str,
) -> Result<Value, AppIpcError> {
    let preferred = if matches!(executor, "claude" | "claudecode" | "claude_code") {
        "anthropic-messages"
    } else if executor == "antigravity" {
        "openai-chat-completions"
    } else {
        "openai-responses"
    };
    let interface = model["config"]["interfaceProtocols"]
        .as_array()
        .is_some_and(|protocols| protocols.iter().any(|protocol| protocol == preferred))
        .then_some(preferred);
    let protocol = interface
        .or_else(|| cloud_protocol(model))
        .ok_or_else(|| cloud_error("The cloud model protocol is unavailable"))?;
    let base_url = crate::agents::runtime_capabilities::api_url(
        backend_url,
        "/api/runtime-work/llm-responses-proxy",
    )
    .map_err(|_| cloud_error("Invalid backend gateway URL"))?;
    let headers = json!({
        "X-Wegent-Model-Type": reference["type"],
        "X-Wegent-Model-Namespace": reference["namespace"],
        "X-Wegent-Model-User-Id": reference["resource_user_id"].to_string(),
        "X-Wegent-Upstream-Header-wecode-executor": executor,
        "X-Wegent-Upstream-Header-wecode-source": "wegent-local",
    });
    let mut config = json!({"model":"openai", "model_id":reference["name"], "wework_model_kind":"cloud",
        "api_format":"responses", "protocol":"openai-responses", "upstream_api_format":protocol,
        "base_url":base_url, "api_key":token, "default_headers":headers});
    if let Some(interface) = interface {
        config["wework_model_interface"] = json!(interface);
        config["default_headers"]["X-Wegent-Model-Interface"] = json!(interface);
    }
    if let Some(window) = model
        .get("contextWindow")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
    {
        config["model_context_window"] = json!(window);
    }
    if let Some(tokens) = model
        .get("maxOutputTokens")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
    {
        config["max_output_tokens"] = json!(tokens);
    }
    Ok(config)
}

fn materialize_cloud_payload(
    payload: &mut Value,
    models: &[Value],
    backend_url: &str,
    token: &str,
) -> Result<(), AppIpcError> {
    if payload
        .pointer("/runnerRouting/model/source")
        .and_then(Value::as_str)
        == Some("cloud")
    {
        let identity = &payload["runnerRouting"]["model"];
        let reference = &identity["cloud_model"];
        let model = authorized_cloud_model(reference, models)?;
        let executor = match identity["runtime"].as_str() {
            Some("claude_code") => "claude",
            Some("acp") => "antigravity",
            _ => "codex",
        };
        let mut config =
            cloud_model_gateway_config(reference, model, backend_url, token, executor)?;
        if executor == "codex" {
            config.as_object_mut().expect("config is an object").extend(
                json!({
                    "codex_catalog_model_id":cloud_catalog_model_id(model),
                    "codex_responses_compat_proxy":true,"tool_profile":"function",
                    "native_tool_search":model.pointer("/config/native_tool_search").and_then(Value::as_bool).unwrap_or(false),
                    "native_namespace_tools":model.pointer("/config/native_namespace_tools").and_then(Value::as_bool).unwrap_or(false),
                    "runtime_config":{"codex":{"use_user_config":false,"configured":true}}
                }).as_object().expect("Codex config is an object").clone()
            );
        }
        payload["modelConfig"] = config.clone();
        for key in ["executionRequest", "execution_request"] {
            if let Some(request) = payload.get_mut(key).filter(|value| value.is_object()) {
                request["model_config"] = config.clone();
            }
        }
    }
    if let Some(profiles) = payload
        .get_mut("memberRuntimeProfiles")
        .and_then(Value::as_array_mut)
    {
        for profile in profiles {
            if let Some(variants) = profile
                .get_mut("modelRuntimeProfiles")
                .and_then(Value::as_array_mut)
            {
                for variant in variants {
                    materialize_cloud_payload(
                        &mut variant["runtimePayload"],
                        models,
                        backend_url,
                        token,
                    )?;
                }
            }
            materialize_cloud_payload(&mut profile["runtimePayload"], models, backend_url, token)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_stand_in_profile_restores_cloud_gateway_for_its_owner() {
        let connection = ConnectionConfig {
            backend_url: "https://connected.example".into(),
            auth_token: "active-session".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        let mut request = ExecutionRequest {
            model_config: json!({
                "wework_model_kind":"cloud", "model_id":"model-a",
                "wework_model_interface":"openai-responses",
                "base_url":format!("https://connected.example{GATEWAY_PATH}"),
                "api_key":"previous-session", "default_headers":{"Authorization":"private"},
                "proxy":{"url":"http://127.0.0.1:7890"}, "proxy_url":"http://127.0.0.1:7890",
                "runtime_config":{"codex":{"configured":true,"use_proxy":true,"proxy_configured":true}}
            }),
            extra: Map::from_iter([
                (
                    "origin".into(),
                    json!({"type":"stand_in_identity","userId":7}),
                ),
                ("user_id".into(), json!(7)),
                (
                    "modelSelection".into(),
                    json!({
                        "modelType":"group", "modelName":"model-a",
                        "options":{"weworkCloudModelNamespace":"team","weworkCloudModelResourceUserId":"23"}
                    }),
                ),
            ]),
            ..Default::default()
        };
        let mut profile = json!({});
        store_runtime_execution_request(&mut profile, &request);
        request = execution_request(&profile).unwrap();
        assert!(request.model_config["api_key"].is_null());
        assert!(request.model_config["default_headers"].is_null());
        assert_eq!(
            request.model_config["wework_model_interface"],
            "openai-responses"
        );
        // Persistence preserves transport proxy settings so non-direct snapshot
        // restorations (such as Claude cloud requests) retain custom/PAC proxies.
        assert_eq!(
            request.model_config["proxy"]["url"],
            "http://127.0.0.1:7890"
        );
        assert_eq!(request.model_config["proxy_url"], "http://127.0.0.1:7890");
        assert_eq!(
            request.model_config["runtime_config"]["codex"]["use_proxy"],
            true
        );
        assert_eq!(
            request.model_config["runtime_config"]["codex"]["proxy_configured"],
            true
        );

        // Valid Claude stand-in cloud profiles (both with desktop proxy flags under
        // runtime_config.codex and without runtime_config.codex) preserve their saved
        // proxy across persistence and restore_stand_in_gateway_credential so
        // prepare_claude_cloud_model_route + local harness proxy continue using it.
        for (bot, runtime_config) in [
            (
                json!([{"id": 1, "shell_type": "ClaudeCode"}]),
                Some(json!({"codex": {"use_proxy": true, "proxy_configured": true}})),
            ),
            (Value::Null, None),
        ] {
            let mut claude_model_config = json!({
                "wework_model_kind":"cloud", "model_id":"claude-cloud-model",
                "base_url":format!("https://connected.example{GATEWAY_PATH}"),
                "api_key":"previous-session", "default_headers":{"Authorization":"private"},
                "proxy":{"url":"http://127.0.0.1:7890"}
            });
            if let Some(runtime_config) = runtime_config {
                claude_model_config["runtime_config"] = runtime_config;
            }
            let claude_cloud = ExecutionRequest {
                bot,
                model_config: claude_model_config,
                extra: Map::from_iter([
                    (
                        "origin".into(),
                        json!({"type":"stand_in_identity","userId":7}),
                    ),
                    ("user_id".into(), json!(7)),
                    (
                        "modelSelection".into(),
                        json!({
                            "modelType":"group", "modelName":"claude-cloud-model",
                            "options":{"weworkCloudModelNamespace":"team","weworkCloudModelResourceUserId":"23"}
                        }),
                    ),
                ]),
                ..Default::default()
            };
            let mut claude_profile = json!({});
            store_runtime_execution_request(&mut claude_profile, &claude_cloud);
            let mut claude_cloud = execution_request(&claude_profile).unwrap();
            assert!(claude_cloud.model_config["api_key"].is_null());
            assert_eq!(
                claude_cloud.model_config["proxy"]["url"],
                "http://127.0.0.1:7890"
            );
            restore_stand_in_gateway_credential(&mut claude_cloud, &connection);
            assert!(claude_cloud.model_config["api_key"].is_null());
            assert_eq!(
                claude_cloud.model_config["proxy"]["url"],
                "http://127.0.0.1:7890"
            );
        }

        // Valid Claude stand-in cloud profile without proxy still restores directly.
        let mut claude_direct = ExecutionRequest {
            bot: json!([{"id": 1, "shell_type": "ClaudeCode"}]),
            model_config: json!({
                "wework_model_kind":"cloud", "model_id":"claude-cloud-model",
                "base_url":format!("https://connected.example{GATEWAY_PATH}")
            }),
            extra: Map::from_iter([
                (
                    "origin".into(),
                    json!({"type":"stand_in_identity","userId":7}),
                ),
                ("user_id".into(), json!(7)),
                (
                    "modelSelection".into(),
                    json!({
                        "modelType":"group", "modelName":"claude-cloud-model",
                        "options":{"weworkCloudModelNamespace":"team","weworkCloudModelResourceUserId":"23"}
                    }),
                ),
            ]),
            ..Default::default()
        };
        restore_stand_in_gateway_credential(&mut claude_direct, &connection);
        assert_eq!(claude_direct.model_config["api_key"], "active-session");
        assert_eq!(
            claude_direct.model_config["default_headers"]
                ["X-Wegent-Upstream-Header-wecode-executor"],
            "claude"
        );

        let mut wrong_owner = request.clone();
        wrong_owner.extra.insert("user_id".into(), json!(11));
        restore_stand_in_gateway_credential(&mut wrong_owner, &connection);
        assert!(wrong_owner.model_config["api_key"].is_null());
        assert_eq!(
            wrong_owner.model_config["proxy"]["url"],
            "http://127.0.0.1:7890"
        );
        let mut wrong_backend = request.clone();
        wrong_backend.model_config["base_url"] =
            json!(format!("https://other.example{GATEWAY_PATH}"));
        restore_stand_in_gateway_credential(&mut wrong_backend, &connection);
        assert!(wrong_backend.model_config["api_key"].is_null());
        assert_eq!(
            wrong_backend.model_config["proxy"]["url"],
            "http://127.0.0.1:7890"
        );
        let mut redirected = request.clone();
        redirected.model_config["requestUrl"] = json!("https://other.example/responses");
        restore_stand_in_gateway_credential(&mut redirected, &connection);
        assert!(redirected.model_config["api_key"].is_null());
        assert_eq!(
            redirected.model_config["proxy"]["url"],
            "http://127.0.0.1:7890"
        );

        // Verified stand-in credential restoration strips saved proxy settings
        // before installing the bearer token so credentials never route via proxy.
        let mut legacy_with_proxy = request.clone();
        restore_stand_in_gateway_credential(&mut legacy_with_proxy, &connection);
        assert_eq!(legacy_with_proxy.model_config["api_key"], "active-session");
        assert!(legacy_with_proxy.model_config.get("proxy").is_none());
        assert!(legacy_with_proxy.model_config.get("proxy_url").is_none());
        assert_eq!(
            legacy_with_proxy.model_config["runtime_config"]["codex"]["use_proxy"],
            false
        );
        assert_eq!(
            legacy_with_proxy.model_config["runtime_config"]["codex"]["proxy_configured"],
            false
        );

        let mut issue_request = request.clone();
        issue_request.extra.insert(
            "origin".into(),
            json!({"type":"issue_dispatch","initiatedBy":"stand_in","userId":7,
                "publicConversation":true,"runtimeTaskId":"issue-task","loopItemId":"issue",
                "projectStore":"cloud","cloudProjectId":"project"}),
        );
        restore_stand_in_gateway_credential(&mut issue_request, &connection);
        assert_eq!(issue_request.model_config["api_key"], "active-session");

        let mut result = issue_request;
        result
            .model_config
            .as_object_mut()
            .unwrap()
            .remove("api_key");
        result.model_config["base_url"] = json!(format!("http://compiler.internal{GATEWAY_PATH}"));
        result.extra.get_mut("origin").unwrap()["backendUrl"] = json!(connection.backend_url);
        result.extra.insert(
            "runtime_command_id".into(),
            json!("stand-in-role-result:receipt"),
        );
        // The recorded entry point only proves the Issue came from a backend, so
        // the same account through another entry point still restores its gateway.
        let mut other_entry = result.clone();
        other_entry.extra.get_mut("origin").unwrap()["backendUrl"] = json!("https://other.example");
        restore_stand_in_gateway_credential(&mut other_entry, &connection);
        assert_eq!(other_entry.model_config["api_key"], "active-session");
        let mut foreign = result.clone();
        foreign.extra.get_mut("origin").unwrap()["userId"] = json!(8);
        restore_stand_in_gateway_credential(&mut foreign, &connection);
        assert!(foreign.model_config["api_key"].is_null());
        let mut direct = result.clone();
        direct.model_config["base_url"] = json!("https://direct-provider.example/v1");
        restore_stand_in_gateway_credential(&mut direct, &connection);
        assert!(direct.model_config["api_key"].is_null());
        restore_stand_in_gateway_credential(&mut result, &connection);
        assert_eq!(result.model_config["api_key"], "active-session");
        assert_eq!(
            result.model_config["base_url"],
            format!("https://connected.example{GATEWAY_PATH}")
        );

        restore_stand_in_gateway_credential(&mut request, &connection);
        assert_eq!(request.model_config["api_key"], "active-session");
        let mut expected = cloud_gateway_headers("group", "team", "23".into(), false);
        expected["X-Wegent-Model-Interface"] = json!("openai-responses");
        assert_eq!(request.model_config["default_headers"], expected);
    }

    #[tokio::test]
    async fn cloud_catalog_and_execution_use_the_connected_users_token() {
        use axum::{http::HeaderMap, routing::get, Json, Router};

        let router = Router::new().route(
            "/api/models/unified",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer synthetic-session-token");
                Json(json!({"data":[model("openai-responses")]}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let handler = RuntimeWorkRpcHandler::new("mac", "unused").with_backend_connection(
            Arc::new(Mutex::new(Some(ConnectionConfig {
                backend_url: url.clone(),
                auth_token: "synthetic-session-token".into(),
                runtime_auth_token: "synthetic-device-token".into(),
                authenticated_user_id: Some(7),
                ..Default::default()
            }))),
        );
        let mut payload = cloud_payload("codex");
        handler
            .materialize_runner_cloud_models(&mut payload)
            .await
            .unwrap();

        let mut protected_ref = payload["runnerRouting"]["model"]["cloud_model"].clone();
        protected_ref["base_url"] = json!("http://untrusted");
        protected_ref["api_key"] = json!("untrusted");
        let upstream = handler
            .protected_runner_model_upstream("opencode", &protected_ref, 7, None)
            .await
            .unwrap();
        assert_eq!(
            upstream.base_url,
            format!("{url}/api/runtime-work/llm-responses-proxy")
        );
        assert_eq!(upstream.api_key, "synthetic-session-token");
        assert_eq!(upstream.model_id.as_deref(), Some("shared-model"));
        assert!(upstream.default_headers.contains(&(
            "X-Wegent-Upstream-Header-wecode-executor".into(),
            "opencode".into()
        )));
        assert!(upstream.request_url.is_none() && upstream.proxy_url.is_none());

        assert!(handler
            .protected_runner_model_upstream("opencode", &protected_ref, 8, None)
            .await
            .is_err());
        let mut former = handler.backend_connection_snapshot().unwrap().unwrap();
        former.backend_url = "http://127.0.0.1:1".into();
        let error = handler
            .protected_runner_model_upstream("opencode", &protected_ref, 7, Some(former))
            .await
            .expect_err("A saved grant cannot switch to another backend for the same user");
        assert_eq!(error.message, "The cloud model connection changed");
        protected_ref["resource_user_id"] = json!(30);
        assert!(handler
            .protected_runner_model_upstream("opencode", &protected_ref, 7, None)
            .await
            .is_err());
        server.abort();
        let config = &payload["executionRequest"]["model_config"];
        assert_eq!(config["api_key"], "synthetic-session-token");
        assert_eq!(
            config["base_url"],
            format!("{url}/api/runtime-work/llm-responses-proxy")
        );
        assert_eq!(config["runtime_config"]["codex"]["use_user_config"], false);
        assert_eq!(config["default_headers"]["X-Wegent-Model-User-Id"], "0");
        assert_eq!(payload["modelConfig"], *config);
    }

    fn cloud_payload(runtime: &str) -> Value {
        json!({
            "runnerRouting": {"model": {
                "runtime": runtime,
                "source": "cloud",
                "cloud_model": {"name": "shared-model", "type": "public", "namespace": "default", "resource_user_id": 0}
            }},
            "executionRequest": {"model_config": {"model_id": "old-native-model"}}
        })
    }

    fn model(protocol: &str) -> Value {
        json!({"name": "shared-model", "type": "public", "namespace": "default", "resourceUserId": 0,
            "config": {"protocol": protocol}, "contextWindow": 100_000})
    }

    #[test]
    fn cloud_gateway_uses_connection_credentials_and_stable_resource_identity() {
        let mut payload = cloud_payload("codex");
        materialize_cloud_payload(
            &mut payload,
            &[model("openai-responses")],
            "http://test-backend",
            "current-user-token",
        )
        .unwrap();
        let config = &payload["executionRequest"]["model_config"];
        assert_eq!(config["model_id"], "shared-model");
        assert_eq!(config["api_key"], "current-user-token");
        assert_eq!(config["model_context_window"], 100_000);
        assert_eq!(config["default_headers"]["X-Wegent-Model-User-Id"], "0");
        assert_eq!(config["default_headers"]["X-Wegent-Model-Type"], "public");
        assert_eq!(config["codex_catalog_model_id"], "wework-gpt-6.1-sol");
    }

    #[test]
    fn cloud_gateway_rejects_removed_models_and_same_name_from_another_owner() {
        let mut payload = cloud_payload("codex");
        assert!(
            materialize_cloud_payload(&mut payload, &[], "http://test-backend", "token").is_err()
        );
        let mut other_owner = model("openai-responses");
        other_owner["resourceUserId"] = json!(7);
        assert!(materialize_cloud_payload(
            &mut payload,
            &[other_owner],
            "http://test-backend",
            "token"
        )
        .is_err());
        assert_eq!(
            payload["executionRequest"]["model_config"]["model_id"],
            "old-native-model"
        );
    }

    #[test]
    fn select_default_cloud_codex_model_ranks_tier_protocol_and_filters_invalid() {
        let invalid = vec![
            json!({"name":"","type":"user","namespace":"default","resourceUserId":1,"config":{"protocol":"openai-responses"}}),
            json!({"name":"inactive","type":"user","namespace":"default","resourceUserId":1,"isActive":false,"config":{"protocol":"openai-responses"}}),
            json!({"name":"disabled","type":"user","namespace":"default","resourceUserId":1,"compatibilityDisabled":true,"config":{"protocol":"openai-responses"}}),
            json!({"name":"unsupported","type":"user","namespace":"default","resourceUserId":1,"config":{"protocol":"unknown"}}),
            json!({"name":"bad-tier","type":"other","namespace":"default","resourceUserId":1,"config":{"protocol":"openai-responses"}}),
        ];
        assert!(select_default_cloud_codex_model(&invalid).is_none());

        let models = vec![
            json!({"name":"pub-responses","type":"public","namespace":"default","resourceUserId":0,"config":{"protocol":"openai-responses"}}),
            json!({"name":"group-claude","type":"group","namespace":"team-a","resourceUserId":9,"config":{"protocol":"anthropic-messages"}}),
            json!({"name":"group-chat","type":"group","namespace":"team-a","resourceUserId":9,"config":{"protocol":"openai-chat-completions"}}),
            json!({"name":"user-chat","type":"user","namespace":"default","resourceUserId":7,"config":{"protocol":"openai-chat-completions"}}),
            json!({"name":"user-responses-first","type":"user","namespace":"default","resourceUserId":7,"config":{"protocol":"openai-responses"}}),
            json!({"name":"user-responses-second","type":"user","namespace":"default","resourceUserId":7,"config":{"protocol":"openai-responses"}}),
        ];
        assert_eq!(
            select_default_cloud_codex_model(&models).unwrap(),
            json!({
                "runtime": "codex",
                "provider": "cloud_gateway",
                "model_id": "user-responses-first",
                "source": "cloud",
                "cloud_model": {
                    "name": "user-responses-first",
                    "type": "user",
                    "namespace": "default",
                    "resource_user_id": 7
                }
            })
        );

        // Without user models, prefers group over public and chat-completions over anthropic.
        assert_eq!(
            select_default_cloud_codex_model(&models[..3]).unwrap()["model_id"],
            "group-chat"
        );
    }

    #[tokio::test]
    async fn default_cloud_codex_model_queries_unified_catalog_with_device_key() {
        use axum::{http::HeaderMap, routing::get, Json, Router};

        let router = Router::new().route(
            "/api/models/unified",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer wg-cloud-device-key");
                Json(json!({"data":[
                    model("anthropic-messages"),
                    json!({"name":"preferred-public","type":"public","namespace":"default","resourceUserId":0,"config":{"protocol":"openai-responses"}})
                ]}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let handler = RuntimeWorkRpcHandler::new("cloud-device", "unused").with_backend_connection(
            Arc::new(Mutex::new(Some(ConnectionConfig {
                backend_url: url,
                auth_token: "wg-cloud-device-key".into(),
                ..Default::default()
            }))),
        );

        let selected = handler
            .stand_in_cloud_catalog()
            .await
            .unwrap()
            .preferred_model()
            .unwrap();
        server.abort();
        assert_eq!(selected["runtime"], "codex");
        assert_eq!(selected["provider"], "cloud_gateway");
        assert_eq!(selected["source"], "cloud");
        assert_eq!(selected["model_id"], "preferred-public");
    }
}
