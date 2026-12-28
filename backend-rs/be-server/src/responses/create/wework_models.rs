// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Wework model selection and the cloud gateway `model_config`
//! (`app/services/wework_api/models.py`,
//! `app/services/chat/trigger/request_preparation.py:475-575`).
use crate::config::AuthConfig;
use crate::permissions::EntityResolvers;
use crate::permissions::ResourceLookup;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde_json::{Map, Value, json};

use crate::background_jobs::project::runtime_rpc;
use crate::http_compat::FastApiError;

use super::WeworkResponseCreate;

#[derive(Debug, Clone)]
pub(super) struct ModelSelection {
    pub(super) model_name: String,
    pub(super) model_type: String,
    pub(super) options: Map<String, Value>,
    /// True when the catalog missed and the selection came from the hidden fallback.
    pub(super) from_persisted: bool,
}

impl ModelSelection {
    pub(super) fn same_cloud_resource(&self, other: &Self) -> bool {
        self.model_name == other.model_name
            && self.model_type == other.model_type
            && [
                "weworkCloudModelNamespace",
                "weworkCloudModelResourceUserId",
            ]
            .iter()
            .all(|key| {
                self.options
                    .get(*key)
                    .is_some_and(|v| Some(v) == other.options.get(*key))
            })
    }

    pub(super) fn apply_cloud_options(&self, config: &mut Value) {
        let reasoning = merged_reasoning(config, &self.options);
        runtime_rpc::apply_model_options(config, &Value::Object(self.options.clone()));
        if let Some(reasoning) = reasoning {
            config["reasoning"] = reasoning;
        }
    }

    pub(super) fn to_value(&self) -> Value {
        json!({
            "modelName": self.model_name,
            "modelType": self.model_type,
            "options": Value::Object(self.options.clone()),
        })
    }
}

/// `models.model_identifier`: `type:namespace:resourceUserId:name`.
pub(super) fn model_identifier(model: &crate::models_unified::models::UnifiedModel) -> String {
    format!(
        "{}:{}:{}:{}",
        model.model_type,
        model.namespace,
        model
            .resource_user_id
            .map(|value| value.to_string())
            .unwrap_or_default(),
        model.name
    )
}

/// `models.selection`: the one authorized catalog entry the request names.
///
/// `allow_hidden` is for a request that continues an existing conversation:
/// the recorded model keeps working after an admin hides it from new
/// selections. New conversations keep the visible catalog.
pub(super) async fn model_selection(
    lookup: ResourceLookup<'_>,
    user: &crate::models_unified::mysql::UserRow,
    body: &WeworkResponseCreate,
    allow_hidden: bool,
) -> Result<ModelSelection, FastApiError> {
    let models = catalog(lookup, user).await?;
    let model_type_filter = body
        .execution
        .as_ref()
        .and_then(|execution| execution.model_type.as_deref());
    let mut matches = models.into_iter().filter(|(model, _)| {
        (body.model == model_identifier(model) || body.model == model.name)
            && model_type_filter.is_none_or(|kind| kind == model.model_type)
    });
    if let Some((model, _)) = matches.next() {
        if matches.next().is_some() {
            return Err(unavailable());
        }
        return Ok(selection_from_catalog(&model, body));
    }
    if !allow_hidden {
        return Err(unavailable());
    }
    persisted_selection(lookup, user, body).await
}

/// The source's unavailable/ambiguous response for a named Wework model.
fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Model unavailable or ambiguous; use an id from GET /models",
    )
}

/// Project one visible catalog entry into the runtime model selection.
fn selection_from_catalog(
    model: &crate::models_unified::models::UnifiedModel,
    body: &WeworkResponseCreate,
) -> ModelSelection {
    let mut options = body
        .execution
        .as_ref()
        .map(|execution| execution.model_options.clone())
        .unwrap_or_default();
    options.insert(
        "weworkCloudModelNamespace".to_string(),
        Value::String(model.namespace.clone()),
    );
    options.insert(
        "weworkCloudModelResourceUserId".to_string(),
        json!(model.resource_user_id.unwrap_or(0)),
    );
    ModelSelection {
        model_name: model.name.clone(),
        model_type: model.model_type.to_string(),
        options,
        from_persisted: false,
    }
}

/// `type:namespace:resourceUserId:name` (`models.model_identifier`).
pub(super) fn parse_model_identifier(value: &str) -> Option<(&str, &str, i64, &str)> {
    let mut parts = value.splitn(4, ':');
    let model_type = parts.next()?;
    let namespace = parts.next()?;
    let owner = parts.next()?.parse::<i64>().ok()?;
    let name = parts.next()?;
    if !matches!(model_type, "public" | "user" | "group") || namespace.is_empty() || name.is_empty()
    {
        return None;
    }
    Some((model_type, namespace, owner, name))
}

/// Derive the catalog model type from the persisted owner and namespace.
pub(super) fn model_type_from_row(
    row: &crate::responses::create::resolution::KindRow,
) -> &'static str {
    if row.user_id == 0 {
        "public"
    } else if row.namespace != "default" {
        "group"
    } else {
        "user"
    }
}

/// Resolve one exact persisted identity, bypassing only the catalog's
/// `isVisible` filter. Activation, group membership and the public-model user
/// whitelist remain execution requirements.
async fn exact_persisted_model(
    lookup: ResourceLookup<'_>,
    user: &crate::models_unified::mysql::UserRow,
    model_type: &str,
    namespace: &str,
    owner: i64,
    name: &str,
) -> Result<Option<crate::responses::create::resolution::KindRow>, FastApiError> {
    use wegent_resource_store::kind_rows::KIND_COLUMNS;

    let user_id = i64::from(user.id);
    match model_type {
        "public" if namespace == "default" && owner == 0 => {}
        "user" if namespace == "default" && owner == user_id => {}
        "group" if namespace != "default" => {
            let groups = crate::permissions::user_groups(
                lookup.mysql,
                lookup.entity_resolvers,
                lookup.redis,
                user_id,
            )
            .await
            .map_err(|error| {
                tracing::error!(?error, "wework persisted model group read failed");
                FastApiError::internal()
            })?;
            if !groups.iter().any(|group| group == namespace) {
                return Ok(None);
            }
        }
        _ => return Ok(None),
    }
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? \
         AND kinds.kind = 'Model' AND kinds.namespace = ? AND kinds.name = ? \
         AND kinds.is_active = true LIMIT 1"
    );
    let row: Option<crate::responses::create::resolution::KindRow> = lookup
        .mysql
        .fetch_optional(sql.as_str(), (owner, namespace, name))
        .await
        .map_err(|error| {
            tracing::error!(?error, "wework persisted model read failed");
            FastApiError::internal()
        })?;
    if model_type == "public"
        && row.as_ref().is_some_and(|row| {
            !wegent_access::public_models::allowed_for_user_name(
                &brz_json::OpaqueJson::from(row.json.0.clone()),
                Some(user.user_name.as_str()),
            )
        })
    {
        return Ok(None);
    }
    Ok(row)
}

/// Resolve a model identity that is absent from the visible catalog.
async fn persisted_selection(
    lookup: ResourceLookup<'_>,
    user: &crate::models_unified::mysql::UserRow,
    body: &WeworkResponseCreate,
) -> Result<ModelSelection, FastApiError> {
    let identity = parse_model_identifier(&body.model);
    let row = if let Some((model_type, namespace, owner, name)) = identity {
        exact_persisted_model(lookup, user, model_type, namespace, owner, name).await?
    } else {
        crate::responses::create::resolution::resolve_model_for_bot(
            lookup.mysql,
            lookup.entity_resolvers,
            lookup.redis,
            i64::from(user.id),
            &body.model,
        )
        .await
        .map_err(|error| {
            tracing::error!(?error, "wework persisted model resolution failed");
            FastApiError::internal()
        })?
    };
    let Some(row) = row else {
        return Err(unavailable());
    };
    let actual_type = model_type_from_row(&row);
    if let Some((model_type, namespace, owner, _)) = identity
        && (model_type != actual_type || namespace != row.namespace || owner != row.user_id)
    {
        return Err(unavailable());
    }
    let requested_type = body
        .execution
        .as_ref()
        .and_then(|execution| execution.model_type.as_deref());
    if requested_type.is_some_and(|value| value != actual_type) {
        return Err(unavailable());
    }
    let json = &row.json.0;
    if crate::responses::create::model_selection::model_category(json.get("spec")) != "llm"
        || !crate::models_unified::models::is_wework_available(json)
    {
        return Err(unavailable());
    }
    let mut options = body
        .execution
        .as_ref()
        .map(|execution| execution.model_options.clone())
        .unwrap_or_default();
    options.insert(
        "weworkCloudModelNamespace".to_string(),
        Value::String(row.namespace.clone()),
    );
    options.insert(
        "weworkCloudModelResourceUserId".to_string(),
        json!(row.user_id),
    );
    Ok(ModelSelection {
        model_name: row.name,
        model_type: actual_type.to_string(),
        options,
        from_persisted: true,
    })
}

pub(super) fn positive_token_limit(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Bool(_) => None,
        Value::Number(number) => number.as_i64().filter(|value| *value > 0),
        Value::String(text) => text.trim().parse::<i64>().ok().filter(|value| *value > 0),
        _ => None,
    }
}

/// `wework_model_token_limits`: executor budgets from the Model CRD.
pub(super) fn wework_model_token_limits(spec: &Value) -> Map<String, Value> {
    let model_config = spec.get("modelConfig");
    let mut limits = Map::new();
    for (source_key, legacy_key, target_key) in [
        ("context_window", "contextWindow", "model_context_window"),
        ("max_output_tokens", "maxOutputTokens", "max_output_tokens"),
    ] {
        // `provider_config.get(source_key)`: `_extract_model_config` copies the
        // top-level `modelConfig` keys, not the nested `env` ones.
        let value = model_config
            .and_then(|config| positive_token_limit(config.get(source_key)))
            .or_else(|| positive_token_limit(spec.get(legacy_key)));
        if let Some(value) = value {
            limits.insert(target_key.to_string(), json!(value));
        }
    }
    limits
}

/// Python truthiness for `env.get("thinking_config") or env.get("thinkingConfig")`.
pub(super) fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

/// `wework_model_config_options`: reasoning and request-policy fields derived
/// from the Model CRD's `modelConfig`.
pub(in crate::responses::create) fn wework_model_config_options(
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
        .filter(|value| json_truthy(value))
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

/// `_catalog_model_id_from_model_spec`: an explicit catalog id, else the Codex
/// catalog slug for the upstream model id.
pub(super) fn catalog_model_id_from_spec(spec: &Value) -> Option<String> {
    let env = spec
        .get("modelConfig")
        .and_then(|config| config.get("env"))?;
    for key in [
        "weworkCloudModelCodexCatalogModelId",
        "weworkCloudModelCatalogModelId",
        "codex_catalog_model_id",
        "codexCatalogModelId",
    ] {
        if let Some(value) = env
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return Some(value.to_string());
        }
    }
    env.get("model_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .or_else(|| env.get("modelId").and_then(Value::as_str))
        .and_then(crate::responses::create::socket_runtime_model::catalog_for_upstream)
        .map(str::to_owned)
}

/// `_build_cloud_gateway_model_config`: the backend LLM gateway config the
/// executor forwards to, with the Model CRD token budgets, request policy and
/// the user's Codex runtime status.
pub(super) async fn cloud_model_config(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    user_id: i64,
    selection: &ModelSelection,
) -> Result<Value, FastApiError> {
    // `_runtime_model_override_values` passes `_get_user(db, user_id)` as the
    // cloud config's `creator`, a second read after the compile's own
    // `_get_user` (`runtime_work_service.py:4670`).
    let user = super::runtime::user_row(lookup.mysql, user_id).await?;
    let mut model_config = base_cloud_model_config(lookup, auth_config, &user, selection).await?;
    crate::responses::create::runtime_config::apply_user_runtime_config(
        lookup.mysql,
        &mut model_config,
        i64::from(user.id),
        Some(&user.preferences),
    )
    .await?;
    selection.apply_cloud_options(&mut model_config);
    Ok(model_config)
}

// The Team compiler attaches the user's runtime settings after compiling its Bots.
pub(super) async fn base_cloud_model_config(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    user: &crate::auth::UserRow,
    selection: &ModelSelection,
) -> Result<Value, FastApiError> {
    let namespace = selection
        .options
        .get("weworkCloudModelNamespace")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let owner = selection
        .options
        .get("weworkCloudModelResourceUserId")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let preferred = "openai-responses";
    let (config, spec, _) = crate::llm_proxy::resolve_model_config_with_spec(
        &lookup,
        user,
        &selection.model_name,
        &selection.model_type,
        namespace,
        owner,
        Some(crate::llm_proxy::ModelInterfaceSelection::Preferred(
            preferred,
        )),
    )
    .await?;
    let selected_interface = spec["modelConfig"]["interfaces"][preferred]
        .is_object()
        .then_some(preferred);
    let protocol =
        crate::llm_proxy::model_config::resolve_llm_proxy_protocol(&selection.model_name, &config)
            .map_err(|error| {
                tracing::error!(?error, "wework cloud model protocol is invalid");
                FastApiError::detail(StatusCode::BAD_REQUEST, "Cloud model protocol is invalid")
            })?;
    let upstream_api_format = match protocol {
        crate::llm_proxy::model_config::Protocol::OpenAiResponses => "openai-responses",
        crate::llm_proxy::model_config::Protocol::OpenAiChatCompletions => {
            "openai-chat-completions"
        }
        crate::llm_proxy::model_config::Protocol::AnthropicMessages => "anthropic-messages",
    };
    let base = Some(wegent_backend_config::public_base_url())
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Cloud model gateway is not configured",
            )
        })?;
    let issued = chrono::Utc::now().timestamp();
    let claims = json!({"sub": user.user_name, "user_id": user.id, "exp": issued + 30 * 60});
    let access = crate::wework_auth_tokens::sign_ordered_jwt(
        &auth_config.jwt_key,
        &auth_config.algorithm,
        &claims.to_string(),
    )?;
    let catalog_model_id =
        catalog_model_id_from_spec(&spec).unwrap_or_else(|| "wework-gpt-6.1-sol".to_string());
    let mut model_config = json!({
        "model": "openai",
        "model_id": selection.model_name,
        "api_format": "responses",
        "protocol": "openai-responses",
        "upstream_api_format": upstream_api_format,
        "codex_catalog_model_id": catalog_model_id,
        "base_url": format!("{}/api/runtime-work/llm-responses-proxy", base.trim_end_matches('/')),
        "api_key": access,
        "default_headers": {
            "X-Wegent-Model-Type": selection.model_type,
            "X-Wegent-Model-Namespace": namespace,
            "X-Wegent-Model-User-Id": owner.to_string(),
            "X-Wegent-Upstream-Header-wecode-executor": "codex",
            "X-Wegent-Upstream-Header-wecode-source": "wegent-agent",
        },
        "runtime_config": {"codex": {"use_user_config": false, "configured": true}},
        "wework_model_kind": "cloud",
        "tool_profile": "function",
        "codex_responses_compat_proxy": true,
    });
    if let Some(interface) = selected_interface {
        model_config["wework_model_interface"] = json!(interface);
        model_config["default_headers"]["X-Wegent-Model-Interface"] = json!(interface);
    }
    if let Some(object) = model_config.as_object_mut() {
        for (key, value) in wework_model_token_limits(&spec) {
            object.insert(key, value);
        }
        for (key, value) in wework_model_config_options(&spec, upstream_api_format)? {
            object.insert(key, value);
        }
    }
    Ok(model_config)
}

/// Apply only selected fields over the model defaults, including nested legacy defaults.
pub(in crate::responses::create) fn merged_reasoning(
    model: &Value,
    options: &Map<String, Value>,
) -> Option<Value> {
    let defaults = model.get("reasoning").and_then(Value::as_object);
    let mut merged = defaults
        .map(|d| d.get("reasoning").and_then(Value::as_object).unwrap_or(d))
        .cloned()
        .unwrap_or_default();
    if let Some(selected) = reasoning_from_model_options(options) {
        merged.extend(selected);
    }
    (!merged.is_empty()).then_some(Value::Object(merged))
}

/// `_reasoning_from_model_options`: UI `reasoning`/`summary` options into the
/// execution reasoning document.
pub(crate) fn reasoning_from_model_options(
    options: &Map<String, Value>,
) -> Option<Map<String, Value>> {
    let reasoning = options.get("reasoning");
    let mut summary = options
        .get("summary")
        .and_then(Value::as_str)
        .map(str::to_string);
    let mut result = Map::new();
    let effort = match reasoning {
        Some(Value::Object(map)) => {
            let effort = map
                .get("effort")
                .or_else(|| map.get("reasoning"))
                .and_then(Value::as_str)
                .map(str::to_string);
            if summary.is_none() {
                summary = map
                    .get("summary")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
            effort
        }
        Some(other) => other.as_str().map(str::to_string),
        None => None,
    };
    if let Some(effort) = effort {
        result.insert("effort".to_string(), Value::String(effort));
    }
    if let Some(summary) = summary {
        result.insert("summary".to_string(), Value::String(summary));
    }
    if result.is_empty() {
        None
    } else {
        Some(result)
    }
}

async fn catalog(
    lookup: ResourceLookup<'_>,
    user: &crate::models_unified::mysql::UserRow,
) -> Result<
    Vec<(
        crate::models_unified::models::UnifiedModel,
        crate::models_unified::mysql::KindRow,
    )>,
    FastApiError,
> {
    let query = crate::models_unified::models::UnifiedQuery {
        shell_type: None,
        include_config: false,
        scope: "all".to_string(),
        group_name: None,
        model_category_type: Some("llm".to_string()),
        client_origin: Some("wework".to_string()),
    };
    // `models.selection(db, user, body)` receives the authenticated user the
    // endpoint already holds (the post-commit reload), not a new read.
    let catalog_user = user;
    crate::models_unified::aggregation::list_available_model_resources(
        lookup.mysql,
        lookup.redis,
        lookup.entity_resolvers,
        catalog_user,
        &query,
    )
    .await
    .map_err(|error| {
        tracing::error!(?error, "wework model catalog read failed");
        FastApiError::internal()
    })
}

#[brz_http_server::get("/api/v1/models", access = public)]
async fn wework_catalog(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[header("x-api-key")] key: Option<&str>,
    #[header("authorization")] auth: Option<&str>,
    execution: Option<String>,
) -> Result<Value, FastApiError> {
    let user = wegent_identity::flexible_auth::wework_api_user(mysql, key, auth).await?;
    if let Some(value) = execution.filter(|v| v != "wework") {
        return Err(FastApiError::request_validation(json!([{
            "type":"literal_error","loc":["query","execution"],"msg":"Input should be 'wework'",
            "input":value,"ctx":{"expected":"'wework'"}
        }])));
    }
    let user = crate::models_unified::mysql::UserRow {
        id: user.id,
        user_name: user.user_name,
        email: user.email,
        git_info: Some(user.git_info),
        is_active: user.is_active != 0,
        role: user.role,
        auth_source: user.auth_source,
        preferences: Some(user.preferences),
    };
    let data:Vec<_>=catalog(ResourceLookup { mysql, redis: redis.as_ref(), entity_resolvers: resolvers },&user).await?.into_iter().map(|(model,_)|json!({
        "id":model_identifier(&model),"object":"model","created":0,"owned_by":model.model_type,"name":model.name
    })).collect();
    Ok(json!({"object":"list","data":data}))
}
