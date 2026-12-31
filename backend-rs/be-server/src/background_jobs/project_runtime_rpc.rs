// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Runtime continuation compiles a fresh transient execution request and waits
//! for acknowledgement through the process-owned Socket.IO subscriber.

use super::store::Node;
use crate::config::AuthConfig;
use crate::permissions::ResourceLookup;
use crate::socketio_rpc::SocketIoRpc;
use crate::{
    auth::UserRow,
    responses::create::{model_config, resolution, tokens},
};
use anyhow::{Context, Result, bail};
use brz_mysql::MysqlService;
use brz_redis::Redis;
use brz_redis::RedisService;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_identity::runtime_model_auth::{DeviceExecution, DeviceModelBinding};

/// Claim-time signing and later command verification must agree on whose
/// identity the device is acting under, including a shared project runner.
pub(crate) fn dispatch_actor(
    execution: &wegent_project_coordination::project_execution::Execution,
    intent: &Value,
    owner: i64,
) -> i64 {
    let selection = wegent_project_coordination::project_execution::runtime_selection(intent);
    if selection["runner_routing"].is_object()
        || intent["origin_context"]
            .get("project_coordination")
            .is_some()
    {
        execution.assigner_user_id
    } else {
        owner
    }
}

/// Signed by the backend for a routed task using another account's runner.
/// The caller must also recheck the live Issue, grant and assignment under lock.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct SharedTask {
    pub id: i64,
    pub claim: i64,
    pub owner: i64,
    pub device: String,
    pub task: String,
}

impl SharedTask {
    pub fn current(
        &self,
        execution: &wegent_project_coordination::project_execution::Execution,
        intent: &Value,
        actor: i32,
    ) -> bool {
        let selection = wegent_project_coordination::project_execution::runtime_selection(intent);
        self.id == execution.id
            && self.id > 0
            && self.claim > 0
            && self.owner == execution.executor_owner_user_id
            && self.owner > 0
            && self.owner != i64::from(actor)
            && actor > 0
            && execution.assigner_user_id == i64::from(actor)
            && selection["runner_routing"].is_object()
            && intent["shared_task_claim"] == self.claim
            && self.device == execution.runtime_device_id
            && !self.device.is_empty()
            && self.task == execution.runtime_task_id
            && !self.task.is_empty()
            && matches!(execution.status.as_str(), "claimed" | "running")
    }
}

const CONTINUATION_METHOD: &str = "runtime.tasks.send";

pub(super) async fn prepare_continuation(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    binding: &Node,
    device: &wegent_project_scheduler::ContinuationDevice,
    message: &str,
    selection: Option<&Value>,
) -> Result<Value> {
    let identity = &device.route;
    let user: UserRow = lookup
        .mysql
        .fetch_one(
            crate::user_reader::USER_BY_ID_QUERY,
            (binding.task_user_id,),
        )
        .await?;
    let execution = direct_execution(
        lookup,
        auth_config,
        DirectExecution {
            user: &user,
            task_id: &binding.task_id,
            device_id: &identity.runtime_device_id,
            message,
            selection,
            device_manager_execution_id: None,
            project_group_execution: false,
            offer: &Default::default(),
            issue_run: None,
            feedback_execution_id: None,
        },
    )
    .await?;
    let mut payload = json!({"deviceId":binding.device_id,"localTaskId":binding.task_id,"message":message,"executionRequest":execution});
    if let Some(selection) = selection {
        payload["modelSelection"] = selection.clone();
    }
    let payload = enforce_remote_runtime_proxy(
        lookup.mysql,
        binding.task_user_id,
        identity.device_type,
        CONTINUATION_METHOD,
        payload,
    )
    .await?;
    confirm_destination(lookup.mysql, binding, device).await?;
    Ok(payload)
}

pub(super) async fn send_continuation(
    redis: Option<&RedisService>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    binding: &Node,
    device: &wegent_project_scheduler::ContinuationDevice,
    payload: Value,
) -> Result<()> {
    let result = publish_on_route(
        redis,
        socketio_rpc,
        binding.task_user_id,
        &device.route,
        CONTINUATION_METHOD,
        payload,
        std::time::Duration::from_secs(120),
    )
    .await?;
    if result["success"] == false || result["accepted"] == false {
        bail!(
            "{}",
            result["error"]
                .as_str()
                .unwrap_or("Runtime continuation was rejected")
        )
    }
    Ok(())
}

// The binding and the transport must still identify the same installation
// used for model selection, including when an App has taken a local alias.
async fn confirm_destination(
    mysql: &MysqlService,
    binding: &Node,
    expected: &wegent_project_scheduler::ContinuationDevice,
) -> Result<()> {
    use crate::device_identity as devices;
    let owner = binding.task_user_id;
    let address = binding.device_id.trim();
    let route = &expected.route.runtime_device_id;
    let current = if let Some(id) = devices::record_id_from_route(address)
        && devices::record_id_from_route(route) == Some(id)
    {
        devices::resolve_owned_device_alias(mysql, owner, address).await?
    } else {
        let rows: Vec<devices::DeviceKindRow> = mysql
            .fetch_all(devices::KINDS_DEVICE_QUERY, (owner,))
            .await?;
        let Some(bound) = devices::resolve_device_alias(&rows, address) else {
            bail!("Device not found, access denied, or ambiguous historical identity");
        };
        devices::resolve_device_alias(&rows, route)
            .filter(|device| device.id == bound.id)
            .cloned()
    };
    if !current.is_some_and(|record| {
        record.id == expected.record_id
            && devices::identity_from_device(&record).as_ref() == Some(&expected.route)
    }) {
        bail!("Device identity changed before runtime continuation");
    }
    Ok(())
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn call(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    user_id: i64,
    device_id: &str,
    method: &str,
    payload: Value,
    timeout: std::time::Duration,
) -> Result<Value> {
    // `runtime_rpc_service.call` resolves the owned route (a MySQL Device
    // read) before consulting the online entry, and uses the resolved runtime
    // device id for the RPC address.
    let route = crate::device_identity::resolve_runtime_route_identity(mysql, user_id, device_id)
        .await
        .map_err(|error| anyhow::anyhow!("Runtime route lookup failed: {error:?}"))?
        .context(
            "Device not found, access denied, or ambiguous historical identity; \
         select a specific device",
        )?;
    call_on_route(
        mysql,
        redis,
        socketio_rpc,
        user_id,
        &route,
        method,
        payload,
        timeout,
    )
    .await
}

/// The caller must resolve the exact device and its current authority before dispatch.
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn call_on_route(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    user_id: i64,
    route: &crate::device_identity::RuntimeRouteIdentity,
    method: &str,
    payload: Value,
    timeout: std::time::Duration,
) -> Result<Value> {
    let payload =
        enforce_remote_runtime_proxy(mysql, user_id, route.device_type, method, payload).await?;
    publish_on_route(
        redis,
        socketio_rpc,
        user_id,
        route,
        method,
        payload,
        timeout,
    )
    .await
}

// Both entry points already applied the proxy policy for this route. Do not
// perform any further configuration lookups after the final authority check.
async fn publish_on_route(
    redis: Option<&RedisService>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    user_id: i64,
    route: &crate::device_identity::RuntimeRouteIdentity,
    method: &str,
    payload: Value,
    timeout: std::time::Duration,
) -> Result<Value> {
    let rpc = socketio_rpc
        .as_ref()
        .context("Socket.IO RPC subscriber is unavailable")?;
    let mut guard = rpc.route_guard();
    let online = crate::device_online_state::read_online_state::<Value>(
        redis,
        user_id,
        &route.runtime_device_id,
    )
    .await
    .map_err(|error| anyhow::anyhow!("Runtime online lookup failed: {error:?}"))?
    .context("Device is offline")?;
    let socket = online["socket_id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .context("Device is offline")?;
    let pending = rpc.begin_for_route(socket, "/local-executor", &mut guard)?;
    let envelope = json!([{"method":method,"payload":payload}]);
    let message = crate::socketio_emit::emit_message_with_callback(
        "runtime:rpc",
        &crate::internal_callback::py_json::python_dumps(&envelope),
        "/local-executor",
        socket,
        Some((socket, pending.id())),
    );
    redis
        .context("Redis is unavailable")?
        .publish(crate::socketio_emit::SOCKETIO_CHANNEL, message)
        .await?;
    let result = pending.wait(timeout).await?;
    Ok(match result {
        Value::Array(mut values) if values.len() == 1 => values.remove(0),
        value => value,
    })
}

pub(crate) struct DirectExecution<'a> {
    pub user: &'a UserRow,
    pub task_id: &'a str,
    pub device_id: &'a str,
    pub message: &'a str,
    pub selection: Option<&'a Value>,
    pub device_manager_execution_id: Option<i64>,
    pub project_group_execution: bool,
    pub offer: &'a crate::loop_item_executions::agent_offer::AgentOffer,
    pub issue_run: Option<wegent_identity::runtime_model_auth::IssueModelRun>,
    pub feedback_execution_id: Option<i64>,
}

pub(crate) async fn direct_execution(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    input: DirectExecution<'_>,
) -> Result<Value> {
    device_execution(lookup, auth_config, input, None, None).await
}

pub(crate) async fn device_execution(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    input: DirectExecution<'_>,
    device: Option<DeviceExecution>,
    shared: Option<SharedTask>,
) -> Result<Value> {
    let DirectExecution {
        user,
        task_id,
        device_id,
        message,
        selection,
        device_manager_execution_id,
        project_group_execution,
        offer,
        issue_run,
        feedback_execution_id,
    } = input;
    // A project device offer does not authorize sharing the assigner's
    // personal session, skill identity or unrestricted model token.
    let scoped_credentials = shared.is_some()
        || issue_run.is_some()
        || project_group_execution
        || offer.device.is_some()
        || offer.model.is_some();
    let mut claims = tokens::scoped_task_claims(
        0,
        0,
        i64::from(user.id),
        &user.user_name,
        device_manager_execution_id,
        scoped_credentials,
    );
    if let Some(binding) = shared {
        claims["shared_task"] = json!(binding);
    }
    if let Some(id) = feedback_execution_id {
        claims["feedback_execution"] =
            json!({"execution_id":id,"device_id":device_id,"task_id":task_id});
    }
    let auth = tokens::sign(auth_config, &claims, "the task token")
        .map_err(|error| anyhow::anyhow!("Task identity creation failed: {error:?}"))?;
    let skill = if scoped_credentials {
        String::new()
    } else {
        let now = chrono::Utc::now().timestamp();
        let ttl = crate::config::env_or_dotenv("SKILL_IDENTITY_TOKEN_EXPIRE_MINUTES")
            .and_then(|value| value.parse::<i64>().ok())
            .unwrap_or(14_400);
        sign(
            auth_config,
            &json!({"type":"skill_identity","user_id":user.id,"user_name":user.user_name,"runtime_type":"executor","runtime_name":format!("wework-runtime-{task_id}"),"iat":now,"exp":now+ttl*60}),
        )?
    };
    let config = runtime_model_config(
        lookup,
        auth_config,
        user,
        selection.unwrap_or(&Value::Null),
        scoped_credentials,
        offer.model.as_ref(),
        issue_run,
        device,
    )
    .await?;
    let generated =
        10_000_000_000_000i64 + (super::store::id().parse::<i64>()? % 8_000_000_000_000);
    let title = message
        .trim()
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(80)
        .collect::<String>();
    let title = if title.is_empty() {
        "Untitled runtime task".into()
    } else {
        title
    };
    Ok(
        json!({"task_id":task_id,"subtask_id":generated+1,"team_id":0,"team_name":"Wework","team_namespace":"default","task_title":title,"subtask_title":format!("{title} - Assistant"),"user":{"id":user.id,"name":user.user_name,"user_name":user.user_name,"email":user.email},"user_id":user.id,"user_name":user.user_name,"bot":[],"bot_name":"","bot_namespace":"wework","model_config":config,"system_prompt":"","prompt":message,"enable_tools":true,"enable_web_search":false,"enable_deep_thinking":false,"new_session":false,"collaboration_model":"single","mode":"code","task_mode":"code","mcp_servers":[],"preload_skills":[],"attachments":[],"auth_token":auth,"skill_identity_token":skill,"runtime_permission_profile":":danger-full-access","device_id":device_id,"execution_target_type":"local","workspace_source":"local_path","project_workspace_path":null,"workspace":{"project":{"project_id":null,"workspace_source":"local_path","execution_target_type":"local","device_id":device_id}},"project_id":null,"runtime_project_key":null,"runtime_project_name":null,"runtime_workspace_roots":[],"project_plugin_ids":[],"origin":null}),
    )
}

pub(crate) fn sign(auth_config: &AuthConfig, claims: &Value) -> Result<String> {
    let algorithm = match auth_config.algorithm.as_str() {
        "HS384" => jsonwebtoken::Algorithm::HS384,
        "HS512" => jsonwebtoken::Algorithm::HS512,
        _ => jsonwebtoken::Algorithm::HS256,
    };
    Ok(jsonwebtoken::encode(
        &jsonwebtoken::Header::new(algorithm),
        claims,
        &jsonwebtoken::EncodingKey::from_secret(auth_config.jwt_key.as_bytes()),
    )?)
}

#[derive(Debug)]
pub(crate) struct IncompleteCloudModelIdentity;

impl std::fmt::Display for IncompleteCloudModelIdentity {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Cloud model identity is incomplete")
    }
}

impl std::error::Error for IncompleteCloudModelIdentity {}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn runtime_model_config(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    user: &UserRow,
    selection: &Value,
    scoped_credentials: bool,
    offer: Option<&crate::loop_item_executions::agent_offer::ModelOffer>,
    issue_run: Option<wegent_identity::runtime_model_auth::IssueModelRun>,
    device: Option<DeviceExecution>,
) -> Result<Value> {
    let model = selection["modelName"].as_str().unwrap_or("");
    let kind = selection["modelType"].as_str();
    let options = &selection["options"];
    let model_owner: UserRow;
    let user = if let Some(grant) = offer {
        if !scoped_credentials
            || kind != Some(grant.model_type())
            || model != grant.name
            || options["weworkCloudModelNamespace"] != grant.namespace
            || super::authority::integer(&options["weworkCloudModelResourceUserId"])
                != Some(i64::from(grant.owner))
            || !options["runnerModelProvider"].is_null()
        {
            bail!("Agent model identity mismatch")
        }
        model_owner = lookup
            .mysql
            .fetch_one(crate::user_reader::USER_BY_ID_QUERY, (grant.grantor,))
            .await?;
        &model_owner
    } else {
        user
    };
    if let Some(provider) = options["runnerModelProvider"]
        .as_str()
        .filter(|value| !value.is_empty())
    {
        return Ok(json!({"model_id":model,"model_provider":provider}));
    }
    if model.is_empty() {
        return Ok(json!({}));
    }
    if matches!(kind, Some("public" | "user" | "group")) {
        let namespace = options["weworkCloudModelNamespace"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or(IncompleteCloudModelIdentity)?;
        let owner = super::authority::integer(&options["weworkCloudModelResourceUserId"])
            .filter(|value| *value >= 0)
            .ok_or(IncompleteCloudModelIdentity)?;
        let preferred = "openai-responses";
        let (config, spec, model_kind_id) = crate::llm_proxy::resolve_model_config_with_spec(
            &lookup,
            user,
            model,
            kind.unwrap(),
            namespace,
            owner,
            Some(match offer {
                Some(grant) => crate::llm_proxy::ModelInterfaceSelection::ProjectOffer {
                    kind_id: grant.resource,
                    preferred: Some(preferred),
                },
                None => crate::llm_proxy::ModelInterfaceSelection::Preferred(preferred),
            }),
        )
        .await
        .map_err(|error| anyhow::anyhow!("Cloud model is unavailable: {error:?}"))?;
        let selected_interface = spec["modelConfig"]["interfaces"][preferred].is_object();
        let protocol =
            crate::llm_proxy::model_config::resolve_llm_proxy_protocol(model, &config)
                .map_err(|error| anyhow::anyhow!("Cloud model protocol is invalid: {error:?}"))?;
        let format = match protocol {
            crate::llm_proxy::model_config::Protocol::OpenAiResponses => "openai-responses",
            crate::llm_proxy::model_config::Protocol::OpenAiChatCompletions => {
                "openai-chat-completions"
            }
            crate::llm_proxy::model_config::Protocol::AnthropicMessages => "anthropic-messages",
        };
        let base = wegent_backend_config::public_base_url();
        if base.trim().is_empty() {
            bail!("Cloud model gateway is not configured");
        }
        let access = if let Some(execution) = device {
            let binding = DeviceModelBinding {
                execution,
                model_kind_id,
                model_user_id: user.id,
                model_user_name: user.user_name.clone(),
                project_model_grant: offer.map(|grant| grant.grant),
            };
            let proof = sign(auth_config, &serde_json::to_value(binding)?)?;
            format!(
                "{}{proof}",
                wegent_protocol::collaboration::DEVICE_MODEL_BINDING_PREFIX
            )
        } else {
            let mut claims = json!({"sub":user.user_name,"user_id":user.id,"exp":chrono::Utc::now().timestamp()+30*60});
            if scoped_credentials {
                claims["model_kind_id"] = json!(model_kind_id);
                if let Some(run) = issue_run {
                    claims["issue_model_run"] = json!(run);
                } else if let Some(grant) = offer {
                    claims["project_model_grant"] = json!(grant.grant);
                }
                claims["scope"] = json!(wegent_identity::runtime_model_auth::MODEL_INFERENCE_SCOPE);
            }
            sign(auth_config, &claims)?
        };
        let mut result = json!({"model":"openai","model_id":model,"api_format":"responses","protocol":"openai-responses","upstream_api_format":format,"codex_catalog_model_id":"wework-gpt-5.6-sol","base_url":format!("{}/api/runtime-work/llm-responses-proxy",base.trim_end_matches('/')),"api_key":access,"default_headers":{"X-Wegent-Model-Type":kind,"X-Wegent-Model-Namespace":namespace,"X-Wegent-Model-User-Id":owner.to_string(),"X-Wegent-Upstream-Header-wecode-executor":"codex","X-Wegent-Upstream-Header-wecode-source":"wegent-agent"},"runtime_config":{"codex":{"use_user_config":false,"configured":true}},"wework_model_kind":"cloud","tool_profile":"function","codex_responses_compat_proxy":true,"native_tool_search":false,"native_namespace_tools":false});
        if selected_interface {
            result["wework_model_interface"] = json!(preferred);
            result["default_headers"]["X-Wegent-Model-Interface"] = json!(preferred);
        }
        apply_model_options(&mut result, options);
        return Ok(result);
    }
    let mut result = json!({"model":"openai","model_id":if model=="codex-gpt-5.5"{"gpt-5.5"}else{model},"api_format":"responses","protocol":"openai-responses"});
    if let Some(resolved) = resolution::resolve_model_for_bot(
        lookup.mysql,
        lookup.entity_resolvers,
        lookup.redis,
        i64::from(user.id),
        model,
    )
    .await?
    {
        let config =
            model_config::extract_model_config(&resolved.json.0["spec"]).map_err(|error| {
                anyhow::anyhow!("Runtime model configuration is invalid: {error:?}")
            })?;
        for (key, value) in config {
            result[key] = value;
        }
    }
    for (from, to) in [
        ("codexProviderId", "model_provider"),
        ("codex_model_provider", "model_provider"),
        ("codexProviderName", "provider_name"),
        ("codex_provider_name", "provider_name"),
        ("codexCatalogModelId", "codex_catalog_model_id"),
    ] {
        if let Some(value) = options[from].as_str().filter(|value| !value.is_empty()) {
            result[to] = json!(value)
        }
    }
    apply_model_options(&mut result, options);
    Ok(result)
}

pub(crate) fn apply_model_options(config: &mut Value, options: &Value) {
    for (from, to) in [
        ("weworkCloudModelNativeToolSearch", "native_tool_search"),
        (
            "weworkCloudModelNativeNamespaceTools",
            "native_namespace_tools",
        ),
    ] {
        if let Some(value) = options[from].as_str() {
            match value.trim().to_lowercase().as_str() {
                "true" => config[to] = json!(true),
                "false" => config[to] = json!(false),
                _ => {}
            }
        }
    }
    for (from, to) in [
        ("weworkCloudModelContextWindow", "model_context_window"),
        ("weworkCloudModelMaxOutputTokens", "max_output_tokens"),
    ] {
        if let Some(value) = super::authority::integer(&options[from]).filter(|value| *value > 0) {
            config[to] = json!(value)
        }
    }
    for key in ["reasoning", "reasoning_effort", "temperature"] {
        if !options[key].is_null() {
            config[key] = options[key].clone();
        }
    }
}

/// `runtime_rpc_service.RUNTIME_MODEL_CONFIG_METHODS`: the methods whose
/// payload carries a `model_config` the account proxy policy applies to.
const RUNTIME_MODEL_CONFIG_METHODS: [&str; 8] = [
    "runtime.text.generate",
    "runtime.tasks.create",
    CONTINUATION_METHOD,
    "runtime.tasks.rollback",
    "runtime.tasks.interrupt_and_send",
    "runtime.tasks.supervisor.set",
    "runtime.automations.create",
    "runtime.automations.update",
];

/// `runtime_rpc_service._enforce_remote_runtime_proxy`: remote/cloud runtime
/// dispatches re-read the account's `UserProxyConfig` and rewrite every
/// `model_config` in the payload with the resulting proxy policy. Methods
/// without a model config (for example `runtime.tasks.get`) are untouched.
async fn enforce_remote_runtime_proxy(
    mysql: &MysqlService,
    user_id: i64,
    device_type: crate::device_identity::DeviceType,
    method: &str,
    payload: Value,
) -> Result<Value> {
    if !matches!(
        device_type,
        crate::device_identity::DeviceType::Cloud | crate::device_identity::DeviceType::Remote
    ) || !RUNTIME_MODEL_CONFIG_METHODS.contains(&method)
        || !contains_model_config(&payload)
    {
        return Ok(payload);
    }
    let proxy_url = crate::users_runtime_configs::proxy_url_for_execution(mysql, user_id)
        .await
        .map_err(|error| {
            anyhow::anyhow!("Failed to resolve cloud device proxy configuration: {error:?}")
        })?;
    let mut payload = payload;
    apply_model_config_proxy(&mut payload, &proxy_url);
    Ok(payload)
}

/// `_runtime_model_configs`: any object value stored under `model_config` or
/// `modelConfig`, at any depth.
fn contains_model_config(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(contains_model_config),
        Value::Object(map) => map.iter().any(|(key, item)| {
            (key == "model_config" || key == "modelConfig") && item.is_object()
                || contains_model_config(item)
        }),
        _ => false,
    }
}

fn apply_model_config_proxy(value: &mut Value, proxy_url: &str) {
    match value {
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| apply_model_config_proxy(item, proxy_url)),
        Value::Object(map) => {
            for (key, item) in map.iter_mut() {
                if (key == "model_config" || key == "modelConfig") && item.is_object() {
                    set_runtime_proxy(item, proxy_url);
                    continue;
                }
                apply_model_config_proxy(item, proxy_url);
            }
        }
        _ => {}
    }
}

/// `_set_runtime_proxy`: a backend-gated cloud model never uses the provider
/// proxy; every other model replaces its proxy with the account URL.
fn set_runtime_proxy(model_config: &mut Value, proxy_url: &str) {
    let Some(config) = model_config.as_object_mut() else {
        return;
    };
    let proxy_url = if uses_backend_model_gateway(config) {
        ""
    } else {
        proxy_url
    };
    config.remove("proxy_url");
    config.remove("proxyUrl");
    if proxy_url.is_empty() {
        config.remove("proxy");
    } else {
        config.insert("proxy".to_string(), json!({"url": proxy_url}));
    }
    let mut runtime_config = config
        .remove("runtimeConfig")
        .or_else(|| config.get("runtime_config").cloned())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    let mut codex = runtime_config
        .get("codex")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let has_proxy = !proxy_url.is_empty();
    codex.insert("use_proxy".to_string(), json!(has_proxy));
    codex.insert("proxy_configured".to_string(), json!(has_proxy));
    runtime_config.insert("codex".to_string(), Value::Object(codex));
    config.insert("runtime_config".to_string(), Value::Object(runtime_config));
}

/// `_uses_backend_model_gateway`: the model already routes through the backend
/// gateway, so device-to-backend traffic must not use a provider proxy.
fn uses_backend_model_gateway(config: &serde_json::Map<String, Value>) -> bool {
    let headers = config.get("default_headers").and_then(Value::as_object);
    let base = config
        .get("base_url")
        .or_else(|| config.get("baseUrl"))
        .and_then(Value::as_str);
    let (Some(headers), Some(base)) = (headers, base) else {
        return false;
    };
    let path_ok = url::Url::parse(base).ok().is_some_and(|url| {
        url.path().trim_end_matches('/') == "/api/runtime-work/llm-responses-proxy"
    });
    path_ok
        && headers
            .keys()
            .any(|key| key.eq_ignore_ascii_case("x-wegent-model-type"))
}
