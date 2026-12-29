// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/runtime-work/llm-responses-proxy/{responses,messages}` — the
//! authenticated LLM proxy gateway for Wework cloud models.
//!
//! Mirrors `app/api/endpoints/runtime_work.llm_responses_proxy_endpoint` and
//! `app/services/llm_proxy_service.proxy_llm_responses`: the Wework local
//! executor authenticates with the user's backend token, names a Model CRD
//! through the `x-wegent-model-*` headers, and the backend resolves the same
//! wire protocol, attaches the provider credentials, and streams the native
//! upstream request and response without further conversion.
//!
//! Provider credential resolution is delegated to the registered
//! [`LlmProxyCredentials`]: the open-source default returns the processed Model
//! CRD value unchanged, while the internal deployment registers a resolver that
//! expands user-scoped placeholders through its API-key service. This keeps the
//! internal domain and credential out of the open-source crate.
//!
//! The source registers three physical siblings (`/chat/completions`,
//! `/messages`, `/v1/messages`) on one handler. `/responses`,
//! `/messages`, and `/chat/completions` are migrated; the `/v1/messages`
//! sibling stays on the Python fallback until it is recorded.
//!
//! Unlike every other migrated API, this route is a hand-written `Handler`
//! rather than a `#[brz_http_server::post]` function: the source forwards every
//! inbound `x-wegent-upstream-header-*` header with its prefix stripped, and the
//! function API can only bind named header parameters. The handler therefore
//! reads the complete request header list, matching
//! `_extract_custom_upstream_headers` and `_extract_runtime_metadata_headers`.
//!
//! Authenticate and read the Model in one transaction. Release its connection
//! before contacting the provider, whose stream may stay open for minutes.

use std::pin::Pin;
use std::sync::LazyLock;
use std::time::Duration;

use async_trait::async_trait;
use brz_http_server::{Bytes, HttpResponse, StatusCode};
use brz_mysql::MysqlTransaction as _;
use futures_util::Stream;
use regex::Regex;
use serde_json::Value;
use tokio::time::{Instant, timeout_at};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_backend_persistence::transaction_outcome::{Completion, run};

use crate::auth::UserRow;
use crate::http_compat::FastApiError;
use wegent_access::permissions;
use wegent_http_compat as http_compat;
use wegent_identity::auth;
use wegent_identity::runtime_model_auth::{
    DeviceModelBinding, InferenceGrant, IssueModelRun, TransactionRuntimeModelUser,
};
use wegent_python_compat::json_compat;

pub mod model_config;
mod route;
mod transport;
mod usage;
use wegent_identity::runtime_model_auth::DelegatedUsage;

pub use route::routes;
pub use route::{CHAT_COMPLETIONS_ROUTE_PATH, MESSAGES_ROUTE_PATH, ROUTE_PATH};

use route::InboundHeaders;

use model_config::{resolve_llm_proxy_protocol, resolve_upstream_target, validate_model_access};

pub use permissions::ResourceLookup as ModelLookup;

pub type IssueGrantCheck<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = brz_mysql::MysqlResult<bool>> + Send + 'a>>;

pub struct LlmProxyState {
    pub auth: wegent_identity::config::AuthConfig,
    pub check_device_execution: for<'a> fn(
        &'a mut brz_mysql::MysqlTransactionService,
        &'a wegent_identity::runtime_model_auth::DeviceModelBinding,
        Option<&'a brz_redis::RedisService>,
        Option<&'a str>,
    ) -> IssueGrantCheck<'a>,
    pub check_issue_grant: for<'a> fn(
        &'a mut brz_mysql::MysqlTransactionService,
        &'a IssueModelRun,
        i32,
        i64,
    ) -> IssueGrantCheck<'a>,
    /// Indexed lookup for a single project offer, compiled at startup.
    pub project_model_grant_sql: String,
    pub mysql: brz_mysql::MysqlService,
    pub redis: Option<brz_redis::RedisService>,
    pub entity_resolvers: permissions::EntityResolvers,
    pub llm_proxy_credentials: std::sync::Arc<dyn LlmProxyCredentials>,
}

/// `MODEL_TYPE_HEADER`.
const MODEL_TYPE_HEADER: &str = "x-wegent-model-type";
/// `MODEL_NAMESPACE_HEADER`.
const MODEL_NAMESPACE_HEADER: &str = "x-wegent-model-namespace";
/// `MODEL_USER_ID_HEADER`.
const MODEL_USER_ID_HEADER: &str = "x-wegent-model-user-id";
/// `SUPPORTED_MODEL_TYPES`.
const SUPPORTED_MODEL_TYPES: [&str; 3] = ["public", "user", "group"];
/// `LONG_CONTEXT_SUFFIXES`: client-side long-context aliases that never name a
/// Model CRD or an upstream model.
const LONG_CONTEXT_SUFFIXES: [&str; 2] = ["[1m]", "+1m"];
/// `CONTEXT_OVERFLOW_STATUSES`: provider statuses that may carry a context
/// overflow error for Anthropic clients.
const CONTEXT_OVERFLOW_STATUSES: [u16; 4] = [400, 413, 422, 460];
/// `CONTEXT_OVERFLOW_MARKERS`.
const CONTEXT_OVERFLOW_MARKERS: [&str; 6] = [
    "对话内容太长",
    "exceeds the context limit",
    "maximum context length",
    "context_length_exceeded",
    "prompt is too long",
    "input is too long",
];
/// Rough characters-per-token ratio used when a provider error carries no count.
const CONTEXT_OVERFLOW_CHARS_PER_TOKEN: usize = 4;
/// `TOKEN_COUNT_PATTERN`.
static TOKEN_COUNT_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(\d{3,})\s*tokens?\b").expect("the token-count pattern is valid")
});
/// Bound for a buffered upstream error body. The source reads the complete body
/// before deciding whether to translate a context overflow; a larger body is
/// reported as an upstream failure instead of growing without limit.
const MAX_UPSTREAM_ERROR_BODY_BYTES: usize = 4 * 1024 * 1024;

/// One budget for authentication, model/credential lookup and the complete response.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);

/// Only the bound model ID and the configuration document are consumed.
fn model_kind_statement(resource_user_id: i64, namespace: &str, model_name: &str) -> String {
    model_query(
        "kinds.id AS kinds_id, kinds.json AS kinds_json",
        resource_user_id,
        namespace,
        model_name,
    )
}

fn model_query(
    columns: &'static str,
    resource_user_id: i64,
    namespace: &str,
    model_name: &str,
) -> String {
    format!(
        "SELECT {columns} \nFROM kinds \n\
         WHERE kinds.user_id = {resource_user_id} AND kinds.kind = 'Model' \
         AND kinds.namespace = {} AND kinds.name = {} \
         AND kinds.is_active = true \n LIMIT 1",
        quote_sql_literal(namespace),
        quote_sql_literal(model_name),
    )
}

/// The `kinds` row read for the resolved Model CRD.
#[derive(Debug, brz_mysql::FromMysqlRow)]
struct ModelKindRow {
    #[mysql(rename = "kinds_json")]
    json: brz_mysql::Json<brz_json::OpaqueJson>,
    #[mysql(rename = "kinds_id")]
    id: i64,
}

/// A boxed byte stream returned as the forwarded upstream response body.
type ProxyStream = Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static>>;

/// Resolves the provider API key before forwarding an LLM proxy request.
///
/// Mirrors `app.services.llm_proxy_service.resolve_model_provider_api_key`.
/// The open-source default returns the processed Model CRD value unchanged; an
/// internal deployment whose Model CRDs carry user-scoped placeholders
/// registers its own resolver before route construction.
///
/// A resolver error becomes the source's `ModelCredentialError` (503
/// `Model credentials unavailable`); implementations must validate a claimed
/// key themselves before returning it.
#[async_trait]
pub trait LlmProxyCredentials: Send + Sync {
    /// Return the credential provider's startup-owned pool for route injection.
    fn http_client(&self) -> Option<&brz_http::Client> {
        None
    }

    /// Resolve the credential for `request`.
    ///
    /// # Errors
    /// Returns an error when the deployment cannot resolve a usable credential.
    async fn provider_api_key(
        &self,
        request: CredentialRequest<'_>,
    ) -> Result<String, FastApiError>;

    /// Rewrites a deployment-owned API-key placeholder in execution-request
    /// sections assembled from raw CRD values.
    ///
    /// Deployments may resolve placeholders in the Bot agent configuration
    /// after resolving the flat model configuration. The default leaves
    /// values unchanged.
    fn replace_api_key_placeholder(&self, _value: &mut Value, _resolved_api_key: &str) {}
}

/// The credential-resolution inputs shared with the registered resolver.
pub struct CredentialRequest<'a> {
    /// Request-bound transport for deployments with an external credential provider.
    pub http: Option<&'a brz_http::RequestHttp<'a>>,
    /// The processed Model CRD `api_key` (`extract_and_process_model_config`).
    pub api_key: &'a str,
    /// The raw Model CRD `api_key` when it carried a placeholder, mirroring the
    /// source's `model_config["_api_key_template"]`.
    pub api_key_template: Option<&'a str>,
    /// The authenticated user id (`current_user.id`).
    pub user_id: i64,
    /// The authenticated user name (`current_user.user_name`).
    pub user_name: &'a str,
}

/// The open-source credential resolver: the processed Model CRD value,
/// validated like the source's core path (`required=False`, so an empty key is
/// allowed and simply omits the provider authorization header).
pub struct StoredLlmProxyCredentials;

#[async_trait]
impl LlmProxyCredentials for StoredLlmProxyCredentials {
    async fn provider_api_key(
        &self,
        request: CredentialRequest<'_>,
    ) -> Result<String, FastApiError> {
        validate_model_api_key(request.api_key, false).ok_or_else(model_credentials_unavailable)
    }
}

/// `validate_model_api_key`: reject unresolved placeholders and header-splitting
/// characters; `required` also rejects an empty key.
pub fn validate_model_api_key(value: &str, required: bool) -> Option<String> {
    let key = value.trim();
    if key.contains("${")
        || value.contains('\r')
        || value.contains('\n')
        || (required && key.is_empty())
    {
        return None;
    }
    Some(key.to_string())
}

/// The authenticated caller and the Model resolved for one proxy request.
struct ProxyRequestContext {
    usage: Option<DelegatedUsage>,
    user: UserRow,
    model_config: model_config::ModelConfig,
    model_name: String,
    body_json: Value,
}

// The device authenticates through the normal personal model path. This
// optional assertion can only narrow access, never select a model or actor.
struct TaskRestriction {
    binding: DeviceModelBinding,
    task: String,
}

fn task_denied() -> FastApiError {
    FastApiError::detail(StatusCode::FORBIDDEN, "Collaboration task access denied")
}

fn task_restriction(
    auth: &wegent_identity::config::AuthConfig,
    principal: &TransactionRuntimeModelUser,
    value: Option<String>,
) -> Result<Option<TaskRestriction>, FastApiError> {
    let Some(value) = value else { return Ok(None) };
    if !matches!(principal, TransactionRuntimeModelUser::PersonalKeyHash(_)) {
        return Err(task_denied());
    }
    let (scope, task) = value.split_once('~').ok_or_else(task_denied)?;
    let binding = DeviceModelBinding::verify_scope(auth, scope)
        .filter(|b| b.execution.turn.is_none() && !task.is_empty())
        .ok_or_else(task_denied)?;
    Ok(Some(TaskRestriction {
        binding,
        task: task.to_owned(),
    }))
}

/// `proxy_llm_responses`.
async fn proxy_llm_responses<'a>(
    state: &LlmProxyState,
    (http, credentials_http): (&brz_http::RequestHttp<'_>, &brz_http::RequestHttp<'_>),
    principal: TransactionRuntimeModelUser,
    headers: &InboundHeaders<'_>,
    body: impl Fn() -> &'a [u8] + Sync,
    path: &str,
    deadline: Instant,
) -> Result<HttpResponse<ProxyStream>, FastApiError> {
    let delegated = matches!(principal, TransactionRuntimeModelUser::Delegated(_));
    let personal = delegated && headers.first(MODEL_TYPE_HEADER).as_deref() == Some("user");
    let model_headers = if delegated {
        ModelHeaders {
            model_type: Some(if personal { "user" } else { "public" }.into()),
            namespace: Some("default".into()),
            resource_user_id: None,
            interface: None,
        }
    } else {
        ModelHeaders::read(headers)
    };
    let is_messages = is_anthropic_messages_request(path, model_headers.interface.as_deref());
    // The source resolves `get_current_user` before the endpoint body parses
    // the request, so the user read must precede even a malformed body.
    let context = timeout_at(
        deadline,
        resolve_request_in_transaction(
            state,
            task_restriction(
                &state.auth,
                &principal,
                headers.first(wegent_protocol::collaboration::TASK_RESTRICTION_HEADER),
            )?,
            principal,
            || parse_request_body(body()),
            model_headers,
        ),
    )
    .await
    .map_err(|_| headers.gateway_error("model lookup exceeded the request deadline", None))?;
    let ProxyRequestContext {
        usage,
        user,
        model_config,
        model_name,
        mut body_json,
    } = context?;

    if delegated {
        if !personal && model_config.api_key_template.is_none() {
            return Err(model_credentials_unavailable());
        }
        validate_delegated_body(&body_json)?;
    }
    let provider_base_url = model_config.base_url.trim().to_string();
    let provider_model_id = model_config.model_id.trim().to_string();
    if provider_base_url.is_empty() || provider_model_id.is_empty() {
        tracing::error!(
            user_id = user.id,
            %model_name,
            "LLM proxy model configuration incomplete"
        );
        return Err(FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Model configuration incomplete",
        ));
    }

    // Resolve the authorized CRD to its provider model before handing bytes to transport.
    let target_model = strip_long_context_suffix(&provider_model_id);
    let body_bytes =
        if !delegated && headers.first("x-wegent-request-mode").as_deref() == Some("passthrough") {
            wegent_protocol::map_request_model(body(), &target_model).map_err(|_| {
                FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid model routing field")
            })?
        } else {
            body_json["model"] = Value::String(target_model);
            crate::json_compat::python_json_value(&body_json).into_bytes()
        };

    // The source validates the endpoint before invoking the deployment
    // credential service (`resolve_llm_proxy_protocol` precedes
    // `resolve_model_provider_api_key`).
    let protocol = resolve_llm_proxy_protocol(&model_name, &model_config)?;
    let provider_api_key =
        resolve_provider_api_key(state, credentials_http, &user, &model_config, deadline).await?;
    // A shared key or an unresolved template must never pay for delegated inference.
    if delegated
        && ((!personal && provider_api_key == model_config.api_key)
            || validate_model_api_key(&provider_api_key, true).is_none())
    {
        return Err(model_credentials_unavailable());
    }
    let (upstream_path, auth_headers) = resolve_upstream_target(protocol, &provider_api_key);
    let upstream_url = model_config::join_upstream_url(&provider_base_url, &upstream_path);

    // `_extract_custom_upstream_headers` runs after credential resolution in the
    // source, so a rejected custom header never suppresses a credential error.
    let custom = if delegated {
        vec![]
    } else {
        headers.custom_upstream_headers()?
    };
    let configured = model_config.default_headers.clone();
    let runtime = if delegated {
        vec![]
    } else {
        headers.runtime_metadata_headers()
    };
    let mut provider_headers = merge_headers_case_insensitive([
        configured.as_slice(),
        custom.as_slice(),
        runtime.as_slice(),
    ]);
    let mut protocol_headers = auth_headers;
    if delegated {
        protocol_headers.push(("content-type".into(), "application/json".into()));
    } else if let Some(content_type) = headers.first("content-type") {
        protocol_headers.push(("content-type".to_string(), content_type));
    }
    if !delegated && let Some(accept) = headers.first("accept") {
        protocol_headers.push(("accept".to_string(), accept));
    }
    provider_headers =
        merge_headers_case_insensitive([provider_headers.as_slice(), protocol_headers.as_slice()]);

    forward_upstream(
        http,
        UpstreamRequest {
            inbound: headers,
            usage: usage.map(|ids| usage::Recorder::new(state.mysql.clone(), ids)),
            url: &upstream_url,
            headers: &provider_headers,
            body: &body_bytes,
            context_window: model_config.context_window,
            is_messages,
            deadline,
        },
    )
    .await
}

// Inference does not authorize retrieving previously stored provider state or
// using a caller-supplied billing identity. Reject the request before forwarding.
fn validate_delegated_body(body: &Value) -> Result<(), FastApiError> {
    if [
        "user",
        "previous_response_id",
        "conversation",
        "prompt",
        "container",
        "mcp_servers",
        "safety_identifier",
        "prompt_cache_key",
    ]
    .iter()
    .any(|field| body.get(*field).is_some())
        || body.get("store").is_some_and(|v| v != false)
        || body.get("tools").is_some_and(|tools| {
            !tools
                .as_array()
                .is_some_and(|a| a.iter().all(|t| t["type"] == "function"))
        })
    {
        return Err(FastApiError::forbidden(
            "Model delegation permits stateless inference only",
        ));
    }
    Ok(())
}

/// Resolve the caller and the Model on one request-scoped transaction.
async fn resolve_request_in_transaction(
    state: &LlmProxyState,
    restriction: Option<TaskRestriction>,
    principal: TransactionRuntimeModelUser,
    parse_body: impl FnOnce() -> Result<(Value, String), FastApiError> + Send,
    mut model_headers: ModelHeaders,
) -> Result<ProxyRequestContext, FastApiError> {
    run(
        &state.mysql,
        async move |transaction| {
            let delegated = matches!(principal, TransactionRuntimeModelUser::Delegated(_));
            let grant_id = match &principal {
                TransactionRuntimeModelUser::Inference(_, _, grant) => grant.clone(),
                _ => None,
            };
            let identity = wegent_identity::runtime_model_auth::runtime_model_user_in_transaction(
                transaction,
                principal,
            )
            .await?;
            if let Some(task) = restriction
                && (task.binding.execution.owner != i64::from(identity.0.id)
                    || !(state.check_device_execution)(
                        transaction,
                        &task.binding,
                        None,
                        Some(&task.task),
                    )
                    .await
                    .map_err(|_| FastApiError::unhandled())?)
            {
                return Err(task_denied());
            }
            if delegated {
                let owner = if model_headers.model_type.as_deref() == Some("user") {
                    identity.0.id
                } else {
                    0
                };
                model_headers.resource_user_id = Some(owner.to_string());
            }
            let mut provided_model = false;
            if let Some(grant) = grant_id {
                let model = identity.1.unwrap_or_default();
                let authorized = match grant {
                    InferenceGrant::Issue(run) => {
                        provided_model = run.model_grant.is_some();
                        (state.check_issue_grant)(transaction, &run, identity.0.id, model).await
                    }
                    InferenceGrant::Device(device) => {
                        provided_model = device.binding.project_model_grant.is_some();
                        (state.check_device_execution)(
                            transaction,
                            &device.binding,
                            state.redis.as_ref(),
                            None,
                        )
                        .await
                    }
                    InferenceGrant::Project(grant) => {
                        provided_model = true;
                        let active: brz_mysql::MysqlResult<Option<(i64,)>> = transaction
                            .fetch_optional(
                                &state.project_model_grant_sql[..],
                                (grant, identity.0.id, model),
                            )
                            .await;
                        active.map(|row| row.is_some())
                    }
                }
                .map_err(|error| {
                    tracing::error!(%error, "Cloud model grant lookup failed");
                    FastApiError::unhandled()
                })?;
                if !authorized {
                    return Err(FastApiError::detail(
                        StatusCode::FORBIDDEN,
                        "Cloud model access denied",
                    ));
                }
            }
            let lookup = ModelLookup {
                mysql: &state.mysql,
                redis: state.redis.as_ref(),
                entity_resolvers: &state.entity_resolvers,
            };
            let context = resolve_proxy_request(
                transaction,
                &lookup,
                identity,
                parse_body()?,
                model_headers,
                provided_model,
            )
            .await?;
            Ok(Completion::Rollback(context))
        },
        FastApiError::unhandled,
    )
    .await
}

struct ModelHeaders {
    model_type: Option<String>,
    namespace: Option<String>,
    resource_user_id: Option<String>,
    interface: Option<String>,
}

impl ModelHeaders {
    fn read(headers: &InboundHeaders<'_>) -> Self {
        Self {
            model_type: headers.first(MODEL_TYPE_HEADER),
            namespace: headers.first(MODEL_NAMESPACE_HEADER),
            resource_user_id: headers.first(MODEL_USER_ID_HEADER),
            interface: headers.first("x-wegent-model-interface"),
        }
    }
}

/// Resolve the authenticated user and the requested Model on the request
/// transaction, in the source dependency order: the user row precedes even an
/// invalid body, and the Model read follows the header and access checks.
async fn resolve_proxy_request(
    transaction: &mut brz_mysql::MysqlTransactionService,
    lookup: &ModelLookup<'_>,
    identity: (UserRow, Option<i64>, Option<DelegatedUsage>),
    parsed_body: (Value, String),
    model_headers: ModelHeaders,
    provided_model: bool,
) -> Result<ProxyRequestContext, FastApiError> {
    let ModelHeaders {
        model_type,
        namespace,
        resource_user_id: resource_user_id_header,
        interface,
    } = model_headers;
    let (user, bound_model_kind_id, usage) = identity;
    let (body_json, model_name) = parsed_body;
    let model_name = strip_long_context_suffix(&model_name);
    let model_type = required_header(model_type, MODEL_TYPE_HEADER)?;
    let namespace = required_header(namespace, MODEL_NAMESPACE_HEADER)?;
    let resource_user_id = resource_user_id(resource_user_id_header)?;
    if provided_model {
        // The signed child grant was checked on this transaction. The Model
        // Kind ID check below additionally binds these headers to its target.
        if bound_model_kind_id.is_none()
            || resource_user_id <= 0
            || model_type
                != if namespace == "default" {
                    "user"
                } else {
                    "group"
                }
        {
            return Err(FastApiError::detail(
                StatusCode::FORBIDDEN,
                "Cloud model access denied",
            ));
        }
    } else {
        validate_model_access(lookup, &user, &model_type, &namespace, resource_user_id).await?;
    }
    let row: Option<ModelKindRow> = transaction
        .fetch_optional(
            model_kind_statement(resource_user_id, &namespace, &model_name),
            (),
        )
        .await
        .unwrap_or_else(|error| {
            tracing::error!(%error, "LLM proxy model kinds dependency failure");
            None
        });
    let (model_config, _spec, _model_kind_id) = model_config_from_row(
        &user,
        &model_name,
        &model_type,
        row,
        Some(ModelInterfaceSelection::Gateway {
            protocol: interface.as_deref(),
            bound_model_id: bound_model_kind_id,
        }),
    )?;
    Ok(ProxyRequestContext {
        usage,
        user,
        model_config,
        model_name,
        body_json,
    })
}

/// `resolve_model_provider_api_key`: resolve for the caller, never the owner of
/// a shared Model, and map every resolver failure to the source's
/// `ModelCredentialError` response.
async fn resolve_provider_api_key(
    state: &LlmProxyState,
    http: &brz_http::RequestHttp<'_>,
    user: &UserRow,
    model_config: &model_config::ModelConfig,
    deadline: Instant,
) -> Result<String, FastApiError> {
    let resolution = timeout_at(
        deadline,
        state
            .llm_proxy_credentials
            .provider_api_key(CredentialRequest {
                http: Some(http),
                api_key: &model_config.api_key,
                api_key_template: model_config.api_key_template.as_deref(),
                user_id: i64::from(user.id),
                user_name: &user.user_name,
            }),
    )
    .await;
    match resolution {
        Ok(Ok(api_key)) if Instant::now() < deadline => Ok(api_key),
        Ok(Err(error)) => {
            tracing::error!(status = %error.status(), "LLM proxy credential resolution failed");
            Err(model_credentials_unavailable())
        }
        _ => {
            tracing::error!("LLM proxy credential resolution timed out");
            Err(model_credentials_unavailable())
        }
    }
}

/// `HTTPException(503, "Model credentials unavailable")`.
fn model_credentials_unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Model credentials unavailable",
    )
}

/// `resolve_llm_proxy_model_config`.
pub async fn resolve_model_config(
    state: &ModelLookup<'_>,
    user: &UserRow,
    model_name: &str,
    model_type: &str,
    namespace: &str,
    resource_user_id: i64,
) -> Result<model_config::ModelConfig, FastApiError> {
    Ok(resolve_model_config_with_spec(
        state,
        user,
        model_name,
        model_type,
        namespace,
        resource_user_id,
        None,
    )
    .await?
    .0)
}

pub enum ModelInterfaceSelection<'a> {
    Gateway {
        protocol: Option<&'a str>,
        bound_model_id: Option<i64>,
    },
    Preferred(&'a str),
    /// A trusted project resolver already checked this exact grant and Kind.
    ProjectOffer {
        kind_id: i64,
        preferred: Option<&'a str>,
    },
}

/// Resolve the effective configuration and return the same Model CRD for callers
/// that also need to inspect token limits or native-tool flags.
pub async fn resolve_model_config_with_spec(
    state: &ModelLookup<'_>,
    user: &UserRow,
    model_name: &str,
    model_type: &str,
    namespace: &str,
    resource_user_id: i64,
    interface: Option<ModelInterfaceSelection<'_>>,
) -> Result<(model_config::ModelConfig, Value, i64), FastApiError> {
    if !matches!(
        interface,
        Some(ModelInterfaceSelection::ProjectOffer { .. })
    ) {
        validate_model_access(state, user, model_type, namespace, resource_user_id).await?;
    }
    let statement = match interface {
        Some(ModelInterfaceSelection::Preferred(_)) => model_query(
            wegent_resource_store::kind_rows::KIND_COLUMNS,
            resource_user_id,
            namespace,
            model_name,
        ),
        _ => model_kind_statement(resource_user_id, namespace, model_name),
    };
    let row = read_model_kind(state, statement).await;
    model_config_from_row(user, model_name, model_type, row, interface)
}

/// Background queue discovery follows the scheduler's full Model entity lookup.
/// Request-time proxy and runner lookups continue to fetch only id and json.
pub async fn resolve_queue_model_config(
    state: &ModelLookup<'_>,
    user: &UserRow,
    model_name: &str,
    model_type: &str,
    namespace: &str,
    resource_user_id: i64,
) -> Result<model_config::ModelConfig, FastApiError> {
    validate_model_access(state, user, model_type, namespace, resource_user_id).await?;
    let sql = model_query(
        wegent_resource_store::kind_rows::KIND_COLUMNS,
        resource_user_id,
        namespace,
        model_name,
    );
    let row = read_model_kind(state, sql).await;
    Ok(model_config_from_row(user, model_name, model_type, row, None)?.0)
}

async fn read_model_kind(state: &ModelLookup<'_>, statement: String) -> Option<ModelKindRow> {
    state
        .mysql
        .fetch_optional(statement, ())
        .await
        .unwrap_or_else(|error| {
            tracing::error!(%error, "LLM proxy model kinds dependency failure");
            None
        })
}

/// The Model row's CRD spec after the access and configuration checks.
fn model_config_from_row(
    user: &UserRow,
    model_name: &str,
    model_type: &str,
    row: Option<ModelKindRow>,
    interface: Option<ModelInterfaceSelection<'_>>,
) -> Result<(model_config::ModelConfig, Value, i64), FastApiError> {
    let Some(row) = row else {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Cloud model not found",
        ));
    };
    if !model_config::model_row_access_allowed(model_type, &row.json.0, &user.user_name) {
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            "Cloud model access denied",
        ));
    }
    let spec = row
        .json
        .0
        .to_value()
        .get("spec")
        .cloned()
        .unwrap_or(Value::Null);
    let interface = match interface {
        Some(ModelInterfaceSelection::Gateway {
            protocol,
            bound_model_id,
        }) => {
            if bound_model_id.is_some_and(|id| id != row.id) {
                return Err(FastApiError::detail(
                    StatusCode::FORBIDDEN,
                    "Cloud model access denied",
                ));
            }
            protocol
        }
        Some(ModelInterfaceSelection::ProjectOffer { kind_id, preferred }) => {
            if kind_id != row.id || !matches!(model_type, "group" | "user") {
                return Err(FastApiError::detail(
                    StatusCode::FORBIDDEN,
                    "Cloud model access denied",
                ));
            }
            preferred.filter(|protocol| spec["modelConfig"]["interfaces"][*protocol].is_object())
        }
        Some(ModelInterfaceSelection::Preferred(protocol)) => spec["modelConfig"]["interfaces"]
            [protocol]
            .is_object()
            .then_some(protocol),
        None => None,
    };
    let config = model_config::extract_effective_model_config(
        &spec,
        i64::from(user.id),
        &user.user_name,
        interface,
    )?;
    model_config::validate_wework_model_config_options(&spec, model_name, &config)?;
    Ok((config, spec, row.id))
}

/// The `resolve_llm_proxy_model_config` read half on the caller's request
/// transaction (its `db.query(Kind)` shares the `get_current_user` session):
/// access checks, then the active Model CRD spec.
pub async fn resolve_model_spec_in_transaction(
    transaction: &mut brz_mysql::MysqlTransactionService,
    lookup: &ModelLookup<'_>,
    user: &UserRow,
    model_name: &str,
    model_type: &str,
    namespace: &str,
    resource_user_id: i64,
) -> Result<Value, FastApiError> {
    validate_model_access(lookup, user, model_type, namespace, resource_user_id).await?;
    let row: Option<ModelKindRow> = transaction
        .fetch_optional(
            model_kind_statement(resource_user_id, namespace, model_name),
            (),
        )
        .await
        .unwrap_or_else(|error| {
            tracing::error!(%error, "model runtime Kind read failed");
            None
        });
    let (_config, spec, _kind_id) = model_config_from_row(user, model_name, model_type, row, None)?;
    Ok(spec)
}

/// The prepared upstream request shared by both physical routes.
struct UpstreamRequest<'a> {
    inbound: &'a InboundHeaders<'a>,
    usage: Option<usage::Recorder>,
    url: &'a str,
    headers: &'a [(String, String)],
    body: &'a [u8],
    context_window: Option<i64>,
    is_messages: bool,
    deadline: Instant,
}

/// `forward_upstream`: send the native request and stream the upstream response.
///
/// The source builds a fresh `httpx.AsyncClient(timeout=600.0)` per call. The
/// request carries no connection-local state, so the target reuses the retained
/// pooled transport. The dispatch deadline ends at headers. The transport resets
/// its read timeout on progress, as HTTPX does for a streaming response.
///
/// A `>= 400` upstream response is buffered instead of streamed so an Anthropic
/// Messages client can receive the source's translated context-overflow error.
async fn forward_upstream(
    http: &brz_http::RequestHttp<'_>,
    request: UpstreamRequest<'_>,
) -> Result<HttpResponse<ProxyStream>, FastApiError> {
    let remaining = request.deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(request
            .inbound
            .gateway_error("request deadline exceeded before upstream dispatch", None));
    }
    let mut builder = http
        .post(request.url)
        .map_err(|error| request.inbound.transport_error("build", error, None))?;
    for (name, value) in request.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    let builder = builder.body(request.body.to_vec());
    let mut response = match timeout_at(request.deadline, builder.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => {
            return Err(request.inbound.transport_error("send", error, None));
        }
        Err(_) => {
            return Err(request
                .inbound
                .gateway_error("upstream response exceeded the request deadline", None));
        }
    };
    let status = response.status();
    let upstream_content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);

    // `text/event-stream` default and Starlette's `text/*` charset rendering.
    let media_type = upstream_content_type.unwrap_or_else(|| "text/event-stream".to_string());
    if status.as_u16() >= 400 {
        let error_body =
            read_upstream_error_body(&mut response, request.deadline, request.inbound).await?;
        if status == StatusCode::BAD_GATEWAY {
            tracing::warn!(
                request_id = request.inbound.log_request_id(),
                upstream_status = status.as_u16(),
                body_bytes = error_body.len(),
                "LLM proxy received upstream 502"
            );
        }
        if request.is_messages
            && let Some(normalized) = normalize_context_overflow(
                status,
                &error_body,
                request.body.len(),
                request.context_window,
            )
        {
            tracing::warn!(
                upstream_status = status.as_u16(),
                "LLM proxy normalized an Anthropic context overflow"
            );
            let rendered =
                serde_json::to_vec(&normalized).map_err(|_| FastApiError::unhandled())?;
            return byte_reply(StatusCode::BAD_REQUEST, "application/json", rendered);
        }
        return byte_reply(status, &media_type, error_body);
    }

    let stream = upstream_stream(
        response,
        request.usage.filter(|_| status.is_success()),
        media_type.starts_with("text/event-stream"),
    );
    let reply = HttpResponse::new(stream).status(status);
    let reply = reply
        .header("content-type", &starlette_media_type(&media_type))
        .map_err(|_| FastApiError::unhandled())?;
    let reply = reply
        .header("cache-control", "no-cache")
        .map_err(|_| FastApiError::unhandled())?;
    // `Connection` is runtime-owned by the server, so the source's
    // `keep-alive` nomination is not re-emitted; the server keeps the
    // connection alive by default.
    let reply = reply
        .header("x-accel-buffering", "no")
        .map_err(|_| FastApiError::unhandled())?;
    Ok(reply)
}

/// Buffers a complete upstream error body under the request deadline.
///
/// The source reads the whole body with `httpx.Response.aread()`; a read error
/// becomes the same `HTTPException(502, "Upstream request failed: ...")` the
/// target already maps from request failures.
async fn read_upstream_error_body(
    response: &mut brz_http::Response,
    deadline: Instant,
    inbound: &InboundHeaders<'_>,
) -> Result<Vec<u8>, FastApiError> {
    let mut body = Vec::new();
    loop {
        if Instant::now() >= deadline {
            return Err(inbound.gateway_error(
                "upstream error body exceeded the request deadline",
                Some(response.status().as_u16()),
            ));
        }
        match timeout_at(deadline, response.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                if body.len().saturating_add(chunk.len()) > MAX_UPSTREAM_ERROR_BODY_BYTES {
                    return Err(inbound.gateway_error(
                        "upstream error body exceeded the read limit",
                        Some(response.status().as_u16()),
                    ));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(Ok(None)) => return Ok(body),
            Ok(Err(error)) => {
                return Err(inbound.transport_error(
                    "read_error_body",
                    error,
                    Some(response.status().as_u16()),
                ));
            }
            Err(_) => {
                return Err(inbound.gateway_error(
                    "upstream error body exceeded the request deadline",
                    Some(response.status().as_u16()),
                ));
            }
        }
    }
}

/// A closed, single-chunk body with the source's `Response` headers.
fn byte_reply(
    status: StatusCode,
    media_type: &str,
    body: impl Into<Bytes>,
) -> Result<HttpResponse<ProxyStream>, FastApiError> {
    let body = body.into();
    let length = body.len() as u64;
    let stream: ProxyStream = Box::pin(futures_util::stream::once(async move { Ok(body) }));
    HttpResponse::new(stream)
        .status(status)
        .content_length(length)
        .header("content-type", &starlette_media_type(media_type))
        .map_err(|_| FastApiError::unhandled())
}

/// The pooled client applies the per-read timeout. Emit a read error once
/// and drop the upstream rather than turning a truncated stream into EOF.
fn upstream_stream(
    response: brz_http::Response,
    usage: Option<usage::Recorder>,
    sse: bool,
) -> ProxyStream {
    Box::pin(futures_util::stream::try_unfold(
        (response, usage),
        move |(mut response, mut usage)| async move {
            while let Some(chunk) = response.chunk().await.map_err(|error| {
                tracing::error!(%error, "LLM proxy upstream response body failed");
                std::io::Error::other(error.to_string())
            })? {
                if !chunk.is_empty() {
                    if let Some(tracker) = usage.as_mut() {
                        tracker.observe(&chunk, sse)
                    }
                    return Ok(Some((chunk, (response, usage))));
                }
            }
            if let Some(tracker) = usage {
                tracker.finish();
            }
            Ok(None)
        },
    ))
}

/// `LLM_PROXY_STREAM_HEADERS`' media type: Starlette appends `; charset=utf-8`
/// to a `text/*` media type that does not already declare a charset, so the
/// recorded `text/event-stream; charset=utf-8` is reproduced.
fn starlette_media_type(media_type: &str) -> String {
    if media_type.starts_with("text/") && !media_type.to_lowercase().contains("charset=") {
        format!("{media_type}; charset=utf-8")
    } else {
        media_type.to_string()
    }
}

/// `strip_long_context_suffix`: Claude Code addresses long-context models
/// through a `[1m]` alias that never names a Model CRD or upstream model.
fn strip_long_context_suffix(model_name: &str) -> String {
    let normalized = model_name.trim();
    let lowercase = normalized.to_lowercase();
    for suffix in LONG_CONTEXT_SUFFIXES {
        if normalized.len() > suffix.len() && lowercase.ends_with(suffix) {
            return normalized[..normalized.len() - suffix.len()]
                .trim_end()
                .to_string();
        }
    }
    normalized.to_string()
}

/// The Responses gateway also carries explicitly selected native Messages requests.
fn is_anthropic_messages_request(path: &str, interface: Option<&str>) -> bool {
    interface == Some("anthropic-messages") || path.trim_end_matches('/').ends_with("/messages")
}

/// `_normalize_context_overflow`: translate a provider context-overflow error
/// for Anthropic clients, which need positive counts with `actual > limit` to
/// size their compaction.
fn normalize_context_overflow(
    status: StatusCode,
    body: &[u8],
    request_body_length: usize,
    context_window: Option<i64>,
) -> Option<Value> {
    if !CONTEXT_OVERFLOW_STATUSES.contains(&status.as_u16()) {
        return None;
    }
    let text = String::from_utf8_lossy(body);
    let lowered = text.to_lowercase();
    if !CONTEXT_OVERFLOW_MARKERS
        .iter()
        .any(|marker| lowered.contains(marker))
    {
        return None;
    }
    let mut actual_tokens = TOKEN_COUNT_PATTERN
        .captures_iter(&text)
        .filter_map(|captures| captures.get(1)?.as_str().parse::<i64>().ok())
        .max()
        .unwrap_or_else(|| {
            (i64::try_from(request_body_length / CONTEXT_OVERFLOW_CHARS_PER_TOKEN)
                .unwrap_or(i64::MAX))
            .max(1)
        });
    actual_tokens = actual_tokens.max(2);
    let limit_tokens = match context_window {
        Some(window) if window > 0 && window < actual_tokens => window,
        _ => (actual_tokens - 1).max(1),
    };
    Some(serde_json::json!({
        "type": "error",
        "error": {
            "type": "invalid_request_error",
            "message": format!(
                "prompt is too long: {actual_tokens} tokens > {limit_tokens} maximum"
            ),
        },
    }))
}

/// `_parse_request_body`.
fn parse_request_body(body: &[u8]) -> Result<(Value, String), FastApiError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| {
        FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "LLM proxy request body must be valid JSON",
        )
    })?;
    let model_name = match &value {
        Value::Object(object) => object
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_) => {
            return Err(FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "LLM proxy request body must be an object",
            ));
        }
    };
    let model_name = model_name.ok_or_else(|| {
        FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "LLM proxy request body model is required",
        )
    })?;
    Ok((value, model_name))
}

/// `_required_header`.
fn required_header(value: Option<String>, name: &str) -> Result<String, FastApiError> {
    let value = value.unwrap_or_default();
    let value = value.trim();
    if value.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Missing {name} header"),
        ));
    }
    Ok(value.to_string())
}

/// `_resource_user_id`.
fn resource_user_id(value: Option<String>) -> Result<i64, FastApiError> {
    let raw = required_header(value, MODEL_USER_ID_HEADER)?;
    let parsed: i64 = raw.parse().map_err(|_| {
        FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Invalid {MODEL_USER_ID_HEADER} header"),
        )
    })?;
    if parsed < 0 {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Invalid {MODEL_USER_ID_HEADER} header"),
        ));
    }
    Ok(parsed)
}

/// `_merge_headers_case_insensitive`: later sources override earlier ones.
fn merge_headers_case_insensitive<const N: usize>(
    sources: [&[(String, String)]; N],
) -> Vec<(String, String)> {
    let mut merged: Vec<(String, String)> = Vec::new();
    for source in sources {
        for (name, value) in source {
            let normalized = name.to_lowercase();
            merged.retain(|(existing, _)| existing.to_lowercase() != normalized);
            merged.push((name.clone(), value.clone()));
        }
    }
    merged
}

impl InboundHeaders<'_> {
    fn gateway_error(&self, reason: &'static str, upstream_status: Option<u16>) -> FastApiError {
        tracing::warn!(
            request_id = self.log_request_id(),
            upstream_status,
            reason,
            "LLM proxy generated 502"
        );
        httpx_request_error(reason)
    }

    fn transport_error(
        &self,
        stage: &'static str,
        error: brz_http::Error,
        upstream_status: Option<u16>,
    ) -> FastApiError {
        // Transport errors may contain a provider URL with credentials.
        tracing::error!(
            request_id = self.log_request_id(),
            upstream_status,
            stage,
            timeout = error.is_timeout(),
            connect = error.is_connect(),
            builder = error.is_builder(),
            body = error.is_body(),
            decode = error.is_decode(),
            "LLM proxy transport failure generated 502"
        );
        httpx_request_error(&error.to_string())
    }
}

/// `httpx.RequestError` mapping of the source's 502
/// (`HTTPException(502, f"Upstream request failed: {exc}")`).
fn httpx_request_error(message: &str) -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_GATEWAY,
        format!("Upstream request failed: {message}"),
    )
}

#[cfg(test)]
#[path = "llm_proxy_tests.rs"]
mod tests;
