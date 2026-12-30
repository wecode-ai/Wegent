// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `understand_media` — the media-understanding MCP server's tool body
//! (`app/mcp_server/tools/media_understanding.py` and
//! `app/services/media_understanding/service.py`).
//!
//! The source registers the tool through `@mcp_tool`, so `tool_registry`'s
//! wrapper resolves the task token, calls the synchronous service in a thread
//! pool, and serializes the returned mapping with
//! `json.dumps(result, ensure_ascii=False, default=str)` before FastMCP wraps
//! it as one `TextContent` plus `structuredContent`. `_resolve_model_config`
//! reads the deployment's fixed multimodal Model CRD and
//! `_resolve_media` accepts exactly one of `context_id`, `attachment_id`, or
//! `media_url`; the model request is one `httpx` POST to
//! `{base_url}/v1/messages`.
//!
//! The database read and the outbound model call are the recorded
//! dependencies of the tool, so this module keeps the source's statement
//! projection and its compact, non-ASCII-preserving request body.

use brz_http::reqwest::Method;
use serde_json::{Map, Value, json};
use wegent_attachments::context_store::{
    SubtaskContextRow, find_accessible_attachment_context, is_image_context, is_video_context,
};
use wegent_attachments::external_media::ExternalMediaReference;
use wegent_execution_preparation::model_config::{
    ModelConfigError, extract_model_config, replace_placeholders_with_sources,
    strip_and_encode_wegent_headers,
};
use wegent_identity::task_token::{self, TaskTokenIdentity};
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

use super::media_understanding::MEDIA_TOOLS;
use super::protocol;
use super::tools;

/// `DEFAULT_MAX_TOKENS` (`app/services/media_understanding/service.py`).
const DEFAULT_MAX_TOKENS: i64 = 4096;
/// `DEFAULT_TIMEOUT_SECONDS`: the source's `httpx.AsyncClient` timeout.
const DEFAULT_TIMEOUT_SECONDS: u64 = 180;
/// `_build_headers`' fixed headers.
const ANTHROPIC_VERSION: &str = "2023-06-01";
/// The source's `httpx.AsyncClient` default `user-agent`.
const SOURCE_USER_AGENT: &str = "python-httpx/0.28.1";
/// `settings.MEDIA_UNDERSTANDING_MODEL_KIND_ID`'s default
/// (`app/core/config.py`), used when the deployment does not override it.
const DEFAULT_MODEL_KIND_ID: i64 = 255323;
/// Upper bound for one model response; the source reads the whole body.
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

const MEDIA_URL_SOURCE: &str = "media_url";
const ATTACHMENT_SOURCE: &str = "attachment";

/// The `tools/call` reply: either a JSON-RPC error or a successful tool result.
pub(crate) enum CallReply {
    Error { code: i64, message: String },
    Result(Value),
}

/// `ToolsCallRequest` handling after the transport accepted the message.
pub(crate) async fn call(
    mysql: &brz_mysql::MysqlService,
    auth_config: &crate::config::AuthConfig,
    task_store: &std::sync::Arc<dyn crate::task_store::TaskStore>,
    external_playback: &std::sync::Arc<dyn crate::ExternalPlaybackResolver>,
    authorization: Option<&str>,
    params: Option<&Value>,
) -> CallReply {
    let Some(object) = params.and_then(Value::as_object) else {
        return invalid_arguments(None);
    };
    let Some(name) = object.get("name").and_then(Value::as_str) else {
        return invalid_arguments(None);
    };
    if !MEDIA_TOOLS.iter().any(|tool| tool.name == name) {
        return CallReply::Error {
            code: protocol::INVALID_PARAMS,
            message: format!("Unknown tool: {name}"),
        };
    }
    let empty = Map::new();
    let arguments = object
        .get("arguments")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    match name {
        "understand_media" => {
            understand_media_call(
                mysql,
                auth_config,
                task_store,
                external_playback,
                authorization,
                arguments,
            )
            .await
        }
        _ => CallReply::Error {
            code: protocol::INVALID_PARAMS,
            message: format!("Unknown tool: {name}"),
        },
    }
}

fn invalid_arguments(name: Option<&str>) -> CallReply {
    CallReply::Error {
        code: protocol::INVALID_PARAMS,
        message: match name {
            Some(name) => format!("Invalid arguments for tool: {name}"),
            None => "Invalid arguments".to_string(),
        },
    }
}

/// One tool reply: the source serializes the returned mapping with
/// `_serialize_result` and FastMCP wraps the string.
fn result_reply(result: &Value) -> CallReply {
    CallReply::Result(tools::text_result(
        crate::json_compat::python_json_value_no_ascii(result),
    ))
}

/// `tool_wrapper`'s unauthenticated branch: an ordinary (non-error) tool
/// result carrying `json.dumps({"error": "Authentication required"})`.
fn authentication_required() -> CallReply {
    CallReply::Result(tools::text_result(
        r#"{"error": "Authentication required"}"#.to_string(),
    ))
}

/// `understand_media` arguments after the FastMCP signature defaults.
struct UnderstandArgs {
    context_id: Option<i64>,
    attachment_id: Option<i64>,
    media_url: Option<String>,
    media_type: String,
    question: String,
    instruction: String,
    context: Map<String, Value>,
}

impl UnderstandArgs {
    fn from_arguments(arguments: &Map<String, Value>) -> Self {
        Self {
            context_id: integer_argument(arguments, "context_id"),
            attachment_id: integer_argument(arguments, "attachment_id"),
            media_url: string_argument(arguments, "media_url"),
            media_type: string_argument(arguments, "media_type").unwrap_or_else(|| "video".into()),
            question: string_argument(arguments, "question").unwrap_or_default(),
            instruction: string_argument(arguments, "instruction").unwrap_or_default(),
            context: sanitize_context(arguments.get("context")),
        }
    }

    /// `understand_media`'s positional contract:
    /// `context_id`, `attachment_id`, `media_url` are `Optional`, and
    /// `media_type` defaults to `"video"`.
    fn sources(&self) -> Vec<&str> {
        let mut sources = Vec::new();
        if self.context_id.is_some_and(|value| value != 0) {
            sources.push("context_id");
        }
        if self.attachment_id.is_some_and(|value| value != 0) {
            sources.push("attachment_id");
        }
        if self
            .media_url
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| !value.is_empty())
        {
            sources.push("media_url");
        }
        sources
    }
}

fn integer_argument(arguments: &Map<String, Value>, key: &str) -> Option<i64> {
    match arguments.get(key)? {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn string_argument(arguments: &Map<String, Value>, key: &str) -> Option<String> {
    arguments.get(key)?.as_str().map(|value| value.to_string())
}

/// `_sanitize_context`: keep only the documented background keys.
fn sanitize_context(value: Option<&Value>) -> Map<String, Value> {
    const ALLOWED: [&str; 6] = [
        "title",
        "description",
        "source_url",
        "transcript",
        "metadata",
        "related_texts",
    ];
    let Some(object) = value.and_then(Value::as_object) else {
        return Map::new();
    };
    object
        .iter()
        .filter(|(key, _)| ALLOWED.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

/// `understand_media`'s tool body.
async fn understand_media_call(
    mysql: &brz_mysql::MysqlService,
    auth_config: &crate::config::AuthConfig,
    task_store: &std::sync::Arc<dyn crate::task_store::TaskStore>,
    external_playback: &std::sync::Arc<dyn crate::ExternalPlaybackResolver>,
    authorization: Option<&str>,
    arguments: &Map<String, Value>,
) -> CallReply {
    let Some(identity) = task_token::verify(auth_config, authorization) else {
        return authentication_required();
    };
    let args = UnderstandArgs::from_arguments(arguments);
    let prepared = match prepare(mysql, task_store, external_playback, &identity, &args).await {
        Ok(prepared) => prepared,
        Err(error) => return result_reply(&error.result()),
    };
    match understand_prepared(prepared).await {
        Ok(result) => result_reply(&result),
        Err(error) => result_reply(&error.result()),
    }
}

/// A `MediaUnderstandingError`: the source returns it as a structured tool
/// result instead of a protocol error.
#[derive(Debug)]
struct MediaUnderstandingError {
    code: &'static str,
    message: String,
}

impl MediaUnderstandingError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// `_error_result`.
    fn result(&self) -> Value {
        json!({
            "status": "error",
            "answer": "",
            "model": "",
            "source": "",
            "error_code": self.code,
            "error_message": self.message,
        })
    }
}

impl std::fmt::Display for MediaUnderstandingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// One resolved media input (`ResolvedMedia`).
struct ResolvedMedia {
    media_type: String,
    source: &'static str,
    media_url: String,
    image_base64: String,
    mime_type: String,
}

/// `PreparedMediaUnderstandingRequest`.
struct PreparedMedia {
    resolved: ResolvedMedia,
    model_config: Map<String, Value>,
    question: String,
    instruction: String,
    context: Map<String, Value>,
}

/// `prepare_understand_media`: DB-backed inputs before the model call.
async fn prepare(
    mysql: &brz_mysql::MysqlService,
    task_store: &std::sync::Arc<dyn crate::task_store::TaskStore>,
    external_playback: &std::sync::Arc<dyn crate::ExternalPlaybackResolver>,
    identity: &TaskTokenIdentity,
    args: &UnderstandArgs,
) -> Result<PreparedMedia, MediaUnderstandingError> {
    let resolved = resolve_media(mysql, task_store, external_playback, identity, args).await?;
    let model_config = resolve_model_config(mysql, identity).await?;
    Ok(PreparedMedia {
        resolved,
        model_config,
        question: args.question.trim().to_string(),
        instruction: args.instruction.trim().to_string(),
        context: args.context.clone(),
    })
}

/// `_resolve_media`.
async fn resolve_media(
    mysql: &brz_mysql::MysqlService,
    task_store: &std::sync::Arc<dyn crate::task_store::TaskStore>,
    external_playback: &std::sync::Arc<dyn crate::ExternalPlaybackResolver>,
    identity: &TaskTokenIdentity,
    args: &UnderstandArgs,
) -> Result<ResolvedMedia, MediaUnderstandingError> {
    if args.media_type != "video" && args.media_type != "image" {
        return Err(MediaUnderstandingError::new(
            "unsupported_media_type",
            "Only image and video media are currently supported",
        ));
    }
    let sources = args.sources();
    if sources.len() != 1 {
        return Err(MediaUnderstandingError::new(
            "invalid_argument",
            "Provide exactly one of context_id, attachment_id, or media_url",
        ));
    }
    if sources[0] != "media_url" {
        let context_id = source_context_id(args);
        return resolve_attachment_media(
            mysql,
            task_store,
            external_playback,
            identity,
            args,
            context_id,
        )
        .await;
    }
    let normalized = args.media_url.as_deref().unwrap_or_default().trim();
    if !is_http_url(normalized) {
        return Err(MediaUnderstandingError::new(
            "invalid_media_url",
            "media_url must be an HTTP(S) URL",
        ));
    }
    Ok(ResolvedMedia {
        media_type: args.media_type.clone(),
        source: MEDIA_URL_SOURCE,
        media_url: normalized.to_string(),
        image_base64: String::new(),
        mime_type: String::new(),
    })
}

/// The single selected attachment id (the source reads `context_id` first).
fn source_context_id(args: &UnderstandArgs) -> i64 {
    args.context_id
        .filter(|value| *value != 0)
        .or(args.attachment_id)
        .unwrap_or(0)
}

/// `_get_accessible_context` plus `_resolve_image_context` /
/// `build_video_content_from_attachment`.
async fn resolve_attachment_media(
    mysql: &brz_mysql::MysqlService,
    task_store: &std::sync::Arc<dyn crate::task_store::TaskStore>,
    external_playback: &std::sync::Arc<dyn crate::ExternalPlaybackResolver>,
    identity: &TaskTokenIdentity,
    args: &UnderstandArgs,
    context_id: i64,
) -> Result<ResolvedMedia, MediaUnderstandingError> {
    let Some(context) = find_accessible_attachment_context(
        mysql,
        task_store.as_ref(),
        context_id,
        identity.user_id,
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, "[media_understanding] context lookup failed");
        MediaUnderstandingError::new("internal_error", error.to_string())
    })?
    else {
        return Err(MediaUnderstandingError::new(
            "context_not_found",
            format!("Context {context_id} was not found"),
        ));
    };
    if args.media_type == "image" {
        return resolve_image_context(&context);
    }
    if !is_video_context(&context) {
        return Err(MediaUnderstandingError::new(
            "unsupported_media_type",
            format!("Context {} is not a video attachment", context.id),
        ));
    }
    let reference = ExternalMediaReference::from_metadata(context.metadata(), &context.mime_type());
    let playback = external_playback
        .resolve_playback_url(&reference, identity.user_id)
        .await
        .map_err(|error| {
            tracing::error!(?error, "[media_understanding] playback resolution failed");
            MediaUnderstandingError::new(
                "internal_error",
                error.detail_message().unwrap_or_default().to_string(),
            )
        })?;
    let Some(playback) = playback.filter(|playback| is_http_url(&playback.url)) else {
        return Err(MediaUnderstandingError::new(
            "video_url_unavailable",
            format!("Failed to resolve video URL for context {}", context.id),
        ));
    };
    Ok(ResolvedMedia {
        media_type: "video".to_string(),
        source: ATTACHMENT_SOURCE,
        media_url: playback.url,
        image_base64: String::new(),
        mime_type: playback.media_type,
    })
}

/// `_resolve_image_context`.
fn resolve_image_context(
    context: &SubtaskContextRow,
) -> Result<ResolvedMedia, MediaUnderstandingError> {
    if !is_image_context(context) {
        return Err(MediaUnderstandingError::new(
            "unsupported_media_type",
            format!("Context {} is not an image attachment", context.id),
        ));
    }
    let Some(image_base64) = context.image_base64.clone() else {
        return Err(MediaUnderstandingError::new(
            "image_payload_unavailable",
            format!("Context {} does not have image payload", context.id),
        ));
    };
    if image_base64.is_empty() {
        return Err(MediaUnderstandingError::new(
            "image_payload_unavailable",
            format!("Context {} does not have image payload", context.id),
        ));
    }
    let mime_type = {
        let declared = context.mime_type();
        if declared.is_empty() {
            "image/jpeg".to_string()
        } else {
            declared
        }
    };
    Ok(ResolvedMedia {
        media_type: "image".to_string(),
        source: ATTACHMENT_SOURCE,
        media_url: String::new(),
        image_base64,
        mime_type,
    })
}

/// `_resolve_model_config`: the fixed multimodal Model CRD plus its processed
/// `env` placeholders and the CRD identity.
async fn resolve_model_config(
    mysql: &brz_mysql::MysqlService,
    identity: &TaskTokenIdentity,
) -> Result<Map<String, Value>, MediaUnderstandingError> {
    let model_kind_id = wegent_backend_config::env_or_dotenv("MEDIA_UNDERSTANDING_MODEL_KIND_ID")
        .and_then(|value| value.trim().parse::<i64>().ok())
        .unwrap_or(DEFAULT_MODEL_KIND_ID);
    if model_kind_id <= 0 {
        return Err(MediaUnderstandingError::new(
            "configuration_error",
            "MEDIA_UNDERSTANDING_MODEL_KIND_ID is not configured",
        ));
    }
    let statement = model_kind_statement(model_kind_id);
    let model: Option<KindRow> = mysql
        .fetch_optional(&statement, ())
        .await
        .map_err(|error| {
            tracing::error!(%error, "[media_understanding] model kind lookup failed");
            MediaUnderstandingError::new("internal_error", error.to_string())
        })?;
    let Some(model) = model else {
        return Err(MediaUnderstandingError::new(
            "configuration_error",
            format!("Media understanding model kind id {model_kind_id} was not found"),
        ));
    };
    let spec = model
        .json
        .0
        .get("spec")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let mut config = extract_model_config(&spec).map_err(model_config_error)?;
    process_model_config_placeholders(&mut config, identity);
    config.insert("model_name".into(), Value::String(model.name.clone()));
    config.insert(
        "model_namespace".into(),
        Value::String(model.namespace.clone()),
    );
    Ok(config)
}

/// `db.query(Kind).filter(...).first()` with the ORM projection: no bound
/// parameters, so the source driver sends it as a text statement.
fn model_kind_statement(model_kind_id: i64) -> String {
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \n\
         WHERE kinds.id = {model_kind_id} AND kinds.kind = 'Model' \
         AND kinds.user_id = 0 AND kinds.is_active = true \n LIMIT 1"
    )
}

/// `extract_and_process_model_config`'s `ValueError` contract: an
/// `Exception` reaches the tool wrapper's failure branch.
fn model_config_error(error: ModelConfigError) -> MediaUnderstandingError {
    MediaUnderstandingError::new("internal_error", error.to_string())
}

/// `_process_model_config_placeholders` for the media request: the task data
/// carries only the task identity, so Team placeholders resolve empty.
fn process_model_config_placeholders(
    model_config: &mut Map<String, Value>,
    identity: &TaskTokenIdentity,
) {
    let user = json!({
        "id": identity.user_id,
        "name": identity.user_name,
        "user_name": identity.user_name,
    });
    let task_data = json!({
        "task_id": identity.task_id,
        "subtask_id": identity.subtask_id,
        "user": user,
        "team": { "name": "", "namespace": "" },
    });
    let mut sources: Map<String, Value> = Map::new();
    sources.insert("agent_config".into(), json!({}));
    sources.insert("model_config".into(), Value::Object(model_config.clone()));
    sources.insert("task_data".into(), task_data);
    sources.insert("user".into(), user);
    sources.insert(
        "env".into(),
        model_config
            .get("default_headers")
            .cloned()
            .unwrap_or(Value::Null),
    );
    if let Some(api_key) = model_config.get("api_key").and_then(Value::as_str)
        && api_key.contains("${")
    {
        let replaced = replace_placeholders_with_sources(api_key, &sources);
        if !replaced.is_empty() {
            model_config.insert("api_key".into(), Value::String(replaced));
        }
    }
    let Some(headers) = model_config
        .get("default_headers")
        .and_then(Value::as_object)
    else {
        return;
    };
    let mut processed = Map::new();
    for (key, value) in headers {
        match value {
            Value::String(text) if text.contains("${") => {
                processed.insert(
                    key.clone(),
                    Value::String(replace_placeholders_with_sources(text, &sources)),
                );
            }
            other => {
                processed.insert(key.clone(), other.clone());
            }
        }
    }
    model_config.insert(
        "default_headers".into(),
        strip_and_encode_wegent_headers(processed),
    );
}

/// `understand_prepared_media`: run the model call and shape the result.
async fn understand_prepared(prepared: PreparedMedia) -> Result<Value, MediaUnderstandingError> {
    let answer = call_model(&prepared).await?;
    let model = prepared
        .model_config
        .get("model_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok(json!({
        "status": "success",
        "answer": answer,
        "model": model,
        "source": prepared.resolved.source,
    }))
}

fn model_request_timeout(config: &Map<String, Value>) -> std::time::Duration {
    ["timeout", "timeout_seconds"]
        .into_iter()
        .filter_map(|key| {
            let value = config.get(key)?;
            let seconds = match value {
                Value::String(s) => s.trim().parse::<f64>().ok()?,
                _ => value.as_f64()?,
            };
            std::time::Duration::try_from_secs_f64(seconds).ok()
        })
        .find(|duration| !duration.is_zero())
        .unwrap_or(std::time::Duration::from_secs(DEFAULT_TIMEOUT_SECONDS))
}

/// `MediaUnderstandingClient.understand_media`: one Anthropic-compatible
/// Messages request.
async fn call_model(prepared: &PreparedMedia) -> Result<String, MediaUnderstandingError> {
    let config = &prepared.model_config;
    validate_model_config(config)?;
    let timeout = model_request_timeout(config);
    let payload = build_payload(
        config,
        &prepared.resolved,
        &prepared.question,
        &prepared.instruction,
        &prepared.context,
    );
    let base_url = config
        .get("base_url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim_end_matches('/')
        .to_string();
    let client = brz_http::Client::builder()
        .connect_timeout(timeout)
        .read_timeout(timeout)
        .build()
        .map_err(|error| MediaUnderstandingError::new("model_error", error.to_string()))?;
    let endpoint = client
        .endpoint(format!("{base_url}/v1/messages"))
        .map_err(|error| MediaUnderstandingError::new("model_error", error.to_string()))?;
    let mut request = endpoint.request(Method::POST);
    for (name, value) in build_headers(config) {
        request = request.header(name, value);
    }
    let fetch = async {
        let response = request
            .json(&payload)
            .send()
            .await
            .map_err(model_transport_error)?;
        let status = response.status();
        if status.is_client_error() || status.is_server_error() {
            return Err(MediaUnderstandingError::new(
                "model_error",
                format!(
                    "Media understanding model request failed: {}",
                    status.as_u16()
                ),
            ));
        }
        read_bounded_body(response).await
    };
    // Ordinary HTTP calls keep independent connect and read timeouts.
    let body = fetch.await?;
    let data: Value = serde_json::from_slice(&body).map_err(|error| {
        MediaUnderstandingError::new(
            "model_error",
            format!("model response was not JSON: {error}"),
        )
    })?;
    extract_text(&data)
}

/// `_validate_config`.
fn validate_model_config(config: &Map<String, Value>) -> Result<(), MediaUnderstandingError> {
    let present = |key: &str| {
        config
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty())
    };
    if config.is_empty() {
        return Err(MediaUnderstandingError::new(
            "configuration_error",
            "Media understanding model is not configured",
        ));
    }
    let missing: Vec<&str> = ["model", "model_id", "api_key", "base_url"]
        .into_iter()
        .filter(|key| !present(key))
        .collect();
    if !missing.is_empty() {
        return Err(MediaUnderstandingError::new(
            "configuration_error",
            format!(
                "Media understanding model config missing fields: {}",
                missing.join(", ")
            ),
        ));
    }
    let provider = config
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_lowercase();
    if provider != "anthropic" && provider != "claude" {
        return Err(MediaUnderstandingError::new(
            "configuration_error",
            "Only Anthropic-compatible media URL models are supported",
        ));
    }
    Ok(())
}

/// `_build_headers`: the fixed Anthropic headers plus the processed
/// `default_headers`, sent with the source client's user agent.
fn build_headers(config: &Map<String, Value>) -> Vec<(String, String)> {
    let mut headers = vec![
        ("content-type".to_string(), "application/json".to_string()),
        (
            "anthropic-version".to_string(),
            ANTHROPIC_VERSION.to_string(),
        ),
        (
            "x-api-key".to_string(),
            config
                .get("api_key")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        ),
        ("user-agent".to_string(), SOURCE_USER_AGENT.to_string()),
    ];
    if let Some(default_headers) = config.get("default_headers").and_then(Value::as_object) {
        for (name, value) in default_headers {
            let Some(value) = value.as_str() else {
                continue;
            };
            if let Some(existing) = headers
                .iter_mut()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
            {
                existing.1 = value.to_string();
            } else {
                headers.push((name.clone(), value.to_string()));
            }
        }
    }
    headers
}

/// `_build_payload`. Field order is the source mapping's insertion order and
/// the body is the source client's compact, non-ASCII-preserving encoding.
fn build_payload(
    config: &Map<String, Value>,
    resolved: &ResolvedMedia,
    question: &str,
    instruction: &str,
    context: &Map<String, Value>,
) -> Value {
    let mut payload = Map::new();
    payload.insert(
        "model".into(),
        config
            .get("model_id")
            .cloned()
            .unwrap_or(Value::String(String::new())),
    );
    payload.insert(
        "max_tokens".into(),
        Value::Number(resolve_max_tokens(config).into()),
    );
    payload.insert("system".into(), Value::String(system_prompt()));
    payload.insert(
        "messages".into(),
        json!([{
            "role": "user",
            "content": [
                media_block(resolved),
                {
                    "type": "text",
                    "text": user_prompt(question, instruction, context),
                },
            ],
        }]),
    );
    Value::Object(payload)
}

/// `_resolve_max_tokens`.
fn resolve_max_tokens(config: &Map<String, Value>) -> i64 {
    ["max_tokens", "max_output_tokens"]
        .into_iter()
        .filter_map(|key| match config.get(key)? {
            Value::Number(number) => number
                .as_i64()
                .or_else(|| number.as_f64().map(|v| v as i64)),
            Value::String(text) => text.trim().parse::<i64>().ok(),
            _ => None,
        })
        .find(|value| *value != 0)
        .unwrap_or(DEFAULT_MAX_TOKENS)
}

/// `_build_media_block`.
fn media_block(resolved: &ResolvedMedia) -> Value {
    if resolved.media_type == "video" {
        return json!({
            "type": "video",
            "source": { "type": "url", "url": resolved.media_url },
        });
    }
    if !resolved.image_base64.is_empty() {
        return json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": if resolved.mime_type.is_empty() {
                    "image/jpeg"
                } else {
                    &resolved.mime_type
                },
                "data": resolved.image_base64,
            },
        });
    }
    json!({
        "type": "image",
        "source": { "type": "url", "url": resolved.media_url },
    })
}

/// `_build_system_prompt`.
fn system_prompt() -> String {
    "You are a media understanding service. Follow the user's question and \
     analysis instruction as the primary task. Use any media modalities that \
     the configured model can understand. If background context is provided, \
     use it only when relevant and do not present unsupported guesses as facts. "
        .to_string()
}

/// `_build_user_prompt`.
fn user_prompt(question: &str, instruction: &str, context: &Map<String, Value>) -> String {
    let mut sections: Vec<String> = Vec::new();
    if !question.is_empty() {
        sections.push(format!("User question:\n{question}"));
    }
    if !instruction.is_empty() {
        sections.push(format!("Analysis instruction:\n{instruction}"));
    }
    if !context.is_empty() {
        sections.push(format!(
            "Background context:\n{}",
            crate::json_compat::python_json_value_no_ascii(&Value::Object(context.clone()))
        ));
    }
    sections.push("Return a concise natural-language answer.".to_string());
    sections.join("\n\n")
}

/// `_extract_text`.
fn extract_text(data: &Value) -> Result<String, MediaUnderstandingError> {
    let Some(content) = data.get("content").and_then(Value::as_array) else {
        return Err(MediaUnderstandingError::new(
            "model_error",
            "Media understanding model returned no content",
        ));
    };
    let mut parts: Vec<&str> = Vec::new();
    for block in content {
        if block.get("type").and_then(Value::as_str) == Some("text")
            && let Some(text) = block.get("text").and_then(Value::as_str)
        {
            parts.push(text);
        }
    }
    let text = parts.join("\n").trim().to_string();
    if text.is_empty() {
        return Err(MediaUnderstandingError::new(
            "model_error",
            "Media understanding model returned empty text",
        ));
    }
    Ok(text)
}

// httpx.ReadTimeout reaches the tool's unexpected-error handler with an empty message.
fn model_timeout() -> MediaUnderstandingError {
    MediaUnderstandingError::new("internal_error", "")
}

fn model_transport_error(error: brz_http::Error) -> MediaUnderstandingError {
    if error.is_timeout() {
        model_timeout()
    } else {
        MediaUnderstandingError::new("model_error", error.to_string())
    }
}

/// Read the whole response body up to [`MAX_RESPONSE_BYTES`].
async fn read_bounded_body(
    mut response: brz_http::Response,
) -> Result<Vec<u8>, MediaUnderstandingError> {
    let mut collected: Vec<u8> = Vec::new();
    loop {
        let chunk = response.chunk().await.map_err(model_transport_error)?;
        let Some(chunk) = chunk else {
            return Ok(collected);
        };
        if collected.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(MediaUnderstandingError::new(
                "model_error",
                "Media understanding model response exceeds the size limit",
            ));
        }
        collected.extend_from_slice(&chunk);
    }
}

/// `_is_http_url`: scheme in `{http, https}` and a non-empty host component.
fn is_http_url(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    if scheme != "http" && scheme != "https" {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    !authority.is_empty()
}

#[cfg(test)]
mod tests;
