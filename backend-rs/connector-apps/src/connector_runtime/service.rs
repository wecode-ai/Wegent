// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Tool discovery for `GET /api/connector-runtime/tools`.
//!
//! Ports `ConnectorRuntimeService.list_tools` and the pieces of
//! `_connected_apps`, `_upstream_tools`, `_tool_from_upstream`, `_server_config`
//! and `_risk_hints` it exercises.
use brz_http_server::StatusCode;
use brz_mysql::Mysql;
use serde_json::{Map, Value, json};

use crate::apps_installed::connection::ConnectorConnection;
use crate::apps_installed::db::{self, UserRow};
use crate::apps_installed::http_tools::{self, HttpToolError};
use crate::apps_installed::mcp::{self, UpstreamTool};
use crate::apps_installed::refresh;
use crate::apps_installed::service::{self as apps, ConnectorApp, SessionError};
use crate::http_compat::FastApiError;

use super::models::{
    ConnectorTool, ConnectorToolCallResponse, RiskHints, ToolAnnotations, default_input_schema,
};

const APP_NOT_FOUND: &str = "Connector app not found";
const TOOL_NOT_FOUND: &str = "Connector tool not found";
const TOOL_DISABLED: &str = "Connector tool is disabled";

/// `list_tools`: every tool of the caller's connected visible apps.
///
/// The connection lookup of `_connected_apps` runs outside the per-app
/// `except HTTPException` branch, so a database failure is a 500 rather than a
/// skipped connector.
pub(crate) async fn list_connected_tools<'a, M>(
    mysql: &M,
    connected: impl Iterator<Item = &'a ConnectorApp> + Send,
    user: &(impl apps::AppUser + Sync),
    grants: &apps::Grants,
    scoped: bool,
) -> Result<Vec<ConnectorTool>, FastApiError>
where
    M: Mysql,
{
    let batches = crate::apps_installed::directory::parallel(
        &connected.collect::<Vec<_>>(),
        |app| async move {
            let mut tools = Vec::new();
            if app.transport == "http" {
                // `_http_tools`: inline `httpTools` definitions filtered by the
                // administrator allowlist, projected exactly like the MCP entry.
                match crate::apps_installed::http_tools::definitions(app) {
                    Ok(definitions) => {
                        for tool in definitions {
                            if !app.allows_tool(&tool.name) {
                                continue;
                            }
                            let annotations = tool
                                .annotations
                                .as_ref()
                                .filter(|_| crate::profiles::managed(app))
                                .and_then(|value| value.project::<ToolAnnotations>());
                            let risk_hints = RiskHints {
                                destructive: Some(
                                    matches!(
                                        tool.method.to_ascii_uppercase().as_str(),
                                        "DELETE" | "PUT" | "PATCH"
                                    ) || annotations
                                        .as_ref()
                                        .is_some_and(ToolAnnotations::destructive),
                                ),
                                open_world: Some(
                                    annotations
                                        .as_ref()
                                        .and_then(|v| v.open_world_hint)
                                        .unwrap_or(true),
                                ),
                            };
                            tools.push(ConnectorTool {
                                name: wegent_protocol::connector::qualify_tool(
                                    &app.slug, &tool.name,
                                ),
                                title: None,
                                description: tool.description,
                                input_schema: tool
                                    .input_schema
                                    .as_ref()
                                    .filter(|schema| schema.is_nonempty_object())
                                    .cloned()
                                    .unwrap_or_else(default_input_schema),
                                annotations,
                                connector_id: app.slug.clone(),
                                connector_slug: app.slug.clone(),
                                connector_name: app.name.clone(),
                                raw_tool_name: tool.name,
                                model_visible: true,
                                risk_hints,
                                source_transport: "http".to_string(),
                                app_id: app.id,
                                app_slug: app.slug.clone(),
                                app_name: app.name.clone(),
                            });
                        }
                    }
                    Err(error) => {
                        tracing::warn!(
                            connector = %app.slug,
                            %error,
                            "skipping invalid HTTP connector during tool discovery"
                        );
                    }
                }
                return Ok(tools);
            }
            // `_upstream_tools` wraps `_server_config` and session failures into a
            // 502 `HTTPException`, which `list_tools` skips.
            let grant = grants.get(&app.slug);
            let row = grant.map(|grant| &grant.row);
            if let Some(cached) = grant
                .filter(|grant| grant.fresh_for(app))
                .and_then(|grant| cached_runtime_tools(app, &grant.connection))
            {
                tools.extend(cached);
                return Ok(tools);
            }
            let (headers, attempted_access) = match apps::session_headers(mysql, app, user).await {
                Ok(headers) => headers,
                Err(error) => {
                    refresh::record_session_error(mysql, row, &error).await;
                    tracing::warn!(
                        connector = %app.slug,
                        %error,
                        "skipping unavailable connector during tool discovery"
                    );
                    return Ok(tools);
                }
            };
            let upstream = match crate::apps_installed::directory::discover(
                mysql,
                grant,
                attempted_access.as_deref(),
                user.user_id(),
                app,
                &headers,
            )
            .await
            {
                Ok(upstream) => upstream,
                Err(mcp::McpError::Busy) if scoped => {
                    return Err(FastApiError::detail(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "MCP discovery busy",
                    ));
                }
                Err(error) => {
                    tracing::warn!(connector=%app.slug,%error,"skipping unavailable connector");
                    return Ok(tools);
                }
            };
            let allowlist = &app.tool_allowlist;
            for tool in upstream.iter() {
                if !allowlist.is_empty() && !allowlist.contains(&tool.name) {
                    continue;
                }
                tools.push(tool_from_upstream(app, tool));
            }
            Ok(tools)
        },
    )
    .await;
    let mut tools = Vec::new();
    for batch in batches {
        tools.extend(batch?);
    }
    Ok(tools)
}

/// `_tool_from_upstream`: project one upstream tool into a `ConnectorTool`.
fn tool_from_upstream(app: &ConnectorApp, tool: &UpstreamTool) -> ConnectorTool {
    let mut annotations = tool
        .annotations
        .as_ref()
        .and_then(|raw| raw.project::<ToolAnnotations>());
    if let Some(annotations) = annotations.as_mut() {
        annotations.drop_null_extras();
    }
    let risk_hints = annotations
        .as_ref()
        .map_or_else(RiskHints::default, |annotations| RiskHints {
            destructive: Some(annotations.destructive()),
            open_world: Some(annotations.open_world()),
        });
    ConnectorTool {
        name: wegent_protocol::connector::qualify_tool(&app.slug, &tool.name),
        title: tool.title.clone(),
        description: tool.description.clone().unwrap_or_default(),
        // `inputSchema or {"type": "object", "properties": {}}`.
        input_schema: tool
            .input_schema
            .as_ref()
            .filter(|schema| schema.is_nonempty_object())
            .map_or_else(default_input_schema, |schema| schema.clone()),
        annotations,
        connector_id: app.slug.clone(),
        connector_slug: app.slug.clone(),
        connector_name: app.name.clone(),
        raw_tool_name: tool.name.clone(),
        model_visible: true,
        risk_hints,
        // `app.transport or "streamable-http"`; `row_to_app` already applies
        // the same default.
        source_transport: app.transport.clone(),
        app_id: app.id,
        app_slug: app.slug.clone(),
        app_name: app.name.clone(),
    }
}

/// `call_tool`: invoke one `<slug>__<tool>` identifier on behalf of `user`.
///
/// Ports `ConnectorRuntimeService.call_tool`: split the qualified name, resolve
/// the catalog app, apply visibility and the tool allowlist, build the session
/// through `_server_config`, then dispatch to the inline HTTP transport or an
/// MCP session (`_server_config` / `_mcp_session` / `_find_tool` /
/// `_coerce_arguments_to_schema` / `call_tool`).
pub(crate) async fn call_tool<M>(
    mysql: &M,
    user: &UserRow,
    name: &str,
    arguments: &Map<String, Value>,
) -> Result<ConnectorToolCallResponse, FastApiError>
where
    M: Mysql,
{
    let Some((app_slug, upstream_name)) = wegent_protocol::connector::split_tool(name) else {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Invalid connector tool name",
        ));
    };
    let app_row = db::find_connector_app_by_slug(mysql, &app_slug)
        .await
        .map_err(database_error)?;
    let Some(app) = app_row.as_ref().map(apps::row_to_app) else {
        return Err(FastApiError::not_found(APP_NOT_FOUND));
    };
    call_app_tool(mysql, user, &app, upstream_name, arguments).await
}

/// All catalogs share allowlist, grant and transport enforcement after the
/// caller has resolved an app in its own namespace.
pub(crate) async fn call_app_tool(
    mysql: &impl Mysql,
    user: &(impl apps::AppUser + Sync),
    app: &ConnectorApp,
    upstream_name: &str,
    arguments: &Map<String, Value>,
) -> Result<ConnectorToolCallResponse, FastApiError> {
    let session = tool_session(mysql, user, app, upstream_name).await?;
    if app.transport == "http" {
        let definition = http_definition(app, upstream_name)?;
        call_http_tool(mysql, app, user, &definition, arguments, &session).await
    } else {
        call_mcp_tool(mysql, app, user, upstream_name, arguments, &session).await
    }
}

pub(crate) async fn tool_session(
    mysql: &impl Mysql,
    user: &(impl apps::AppUser + Sync),
    app: &ConnectorApp,
    upstream_name: &str,
) -> Result<apps::CallSession, FastApiError> {
    if !apps::is_visible_for_role(app, user.role()) {
        return Err(FastApiError::not_found(APP_NOT_FOUND));
    }
    // `_require_tool_enabled`: an empty allowlist enables every tool.
    if !app.allows_tool(upstream_name) {
        return Err(FastApiError::forbidden(TOOL_DISABLED));
    }
    // `_server_config`: provider headers plus the caller's credential and user
    // context. For `auth_type == "none"` this performs no connection read.
    apps::session_for_call(mysql, app, user)
        .await
        .map_err(|error| session_error(&app.slug, error))
}

pub(crate) fn http_definition(
    app: &ConnectorApp,
    upstream_name: &str,
) -> Result<http_tools::HttpTool, FastApiError> {
    let definition = http_tools::definition(app, upstream_name).map_err(|error| {
        tracing::error!(connector = %app.slug, %error, "connector HTTP tool configuration is invalid");
        FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Connector HTTP tool configuration is invalid",
        )
    })?;
    definition.ok_or_else(|| FastApiError::not_found(TOOL_NOT_FOUND))
}

pub(crate) async fn call_http_tool(
    mysql: &impl Mysql,
    app: &ConnectorApp,
    user: &(impl apps::AppUser + Sync),
    definition: &http_tools::HttpTool,
    arguments: &Map<String, Value>,
    session: &apps::CallSession,
) -> Result<ConnectorToolCallResponse, FastApiError> {
    let attempted_access = session.attempted_access.as_deref();
    match http_tools::call(
        app,
        user.user_id(),
        definition,
        &Value::Object(arguments.clone()),
        &session.headers,
    )
    .await
    {
        Ok(call) => {
            // Both task calls and observations may outlive their installation
            // or grant. Never deliver a stale result to the assistant.
            if crate::profiles::assistant_id(app).is_some() {
                apps::verify_activation(mysql, app, user.user_id(), session.grant.as_ref())
                    .await
                    .map_err(|error| session_error(&app.slug, error))?;
            }
            Ok(tool_call_response(call))
        }
        Err(HttpToolError::Busy) => Err(FastApiError::detail(
            StatusCode::TOO_MANY_REQUESTS,
            HttpToolError::Busy.to_string(),
        )),
        Err(HttpToolError::InvalidArguments(message)) => Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            message,
        )),
        Err(HttpToolError::InvalidSchema) => Err(FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Connector HTTP tool schema is invalid",
        )),
        Err(HttpToolError::InvalidConfiguration) => Err(FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Connector HTTP tool configuration is invalid",
        )),
        Err(HttpToolError::Upstream(message)) => {
            Err(FastApiError::detail(StatusCode::BAD_GATEWAY, message))
        }
        Err(HttpToolError::Unauthorized(message)) => {
            Err(
                authorization_failure(mysql, app, user, attempted_access, &message)
                    .await
                    .unwrap_or_else(|| {
                        FastApiError::detail(StatusCode::BAD_GATEWAY, tool_failure_detail(&message))
                    }),
            )
        }
    }
}

async fn call_mcp_tool<M: Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    user: &(impl apps::AppUser + Sync),
    upstream_name: &str,
    arguments: &Map<String, Value>,
    session: &apps::CallSession,
) -> Result<ConnectorToolCallResponse, FastApiError> {
    let headers = &session.headers;
    let attempted_access = session.attempted_access.as_deref();
    let connection = session.grant.as_ref();
    let cached = connection
        .filter(|c| c.fresh_for(app))
        .and_then(|c| {
            c.connection
                .tool_summaries
                .iter()
                .find(|t| t.raw_tool_name.as_deref() == Some(upstream_name))
        })
        .and_then(|t| {
            let metadata = t.runtime_metadata.as_ref()?.to_value();
            Some((
                t.input_schema.clone(),
                metadata.get("outputSchema")?.clone(),
            ))
        });
    let from_cache = cached.is_some();
    let cached = if cached.is_none()
        && let Some(grant) = connection
    {
        let tools = crate::apps_installed::directory::discover(
            mysql,
            Some(grant),
            attempted_access,
            user.user_id(),
            app,
            headers,
        )
        .await
        .map_err(|error| match error {
            mcp::McpError::Busy => {
                FastApiError::detail(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
            mcp::McpError::Unauthorized(_) => FastApiError::unauthorized(format!(
                "Connector '{}' requires authorization",
                app.slug
            )),
            _ => FastApiError::detail(StatusCode::BAD_GATEWAY, "Connector discovery failed"),
        })?;
        let tool = tools
            .iter()
            .find(|t| t.name == upstream_name)
            .ok_or_else(|| FastApiError::not_found(TOOL_NOT_FOUND))?;
        Some((
            tool.input_schema.clone(),
            tool.output_schema
                .as_ref()
                .map(|s| s.to_value())
                .unwrap_or(Value::Null),
        ))
    } else {
        cached
    };
    let call = async {
        let mut session = mcp::McpSession::open(&app.transport, &app.mcp_url, headers).await?;
        let (input, output) = match cached {
            Some(pair) => pair,
            None => {
                let Some(tool) = mcp::find_tool(&mut session, upstream_name).await? else {
                    return Ok(None);
                };
                (
                    tool.input_schema,
                    tool.output_schema
                        .map(|s| s.to_value())
                        .unwrap_or(Value::Null),
                )
            }
        };
        let schema = input.map(|s| s.to_value()).filter(Value::is_object);
        let tool_name = upstream_name;
        let coerced = coerce_arguments(schema.as_ref(), arguments);
        let result = session
            .request(
                "tools/call",
                Some(json!({"name":tool_name,"arguments":Value::Object(coerced)})),
            )
            .await?;
        if result["isError"] != true
            && !output.is_null()
            && let Err(error) = validate_output(&output, &result)
        {
            if !from_cache {
                return Err(error);
            }
            // Revalidate the completed result. Never replay a potentially mutating call.
            let tools = mcp::list_tools_session(&mut session).await?;
            if let (Some(grant), Some(access)) = (connection, attempted_access) {
                crate::apps_installed::directory::save(mysql, app, &grant.row, access, &tools)
                    .await;
            }
            let tool = tools
                .iter()
                .find(|tool| tool.name == upstream_name)
                .ok_or(error)?;
            if let Some(schema) = &tool.output_schema {
                validate_output(&schema.to_value(), &result)?;
            }
        }
        Ok(Some(mcp::ToolCall::from_result(&result)))
    };
    match crate::apps_installed::admission::run(app, user.user_id(), false, call).await {
        Ok(Some(result)) => Ok(tool_call_response(result)),
        Ok(None) => Err(FastApiError::not_found(TOOL_NOT_FOUND)),
        Err(error) => Err(mcp_failure(mysql, app, user, attempted_access, error).await),
    }
}

/// `_coerce_arguments_to_schema`: nudge scalar arguments toward the upstream
/// JSON Schema types a model occasionally gets wrong.
fn coerce_arguments(schema: Option<&Value>, arguments: &Map<String, Value>) -> Map<String, Value> {
    let mut coerced = arguments.clone();
    let Some(properties) = schema
        .filter(|schema| schema.is_object())
        .and_then(|schema| schema.get("properties"))
        .and_then(Value::as_object)
    else {
        return coerced;
    };
    for (key, value) in arguments {
        let Some(property) = properties.get(key).and_then(Value::as_object) else {
            continue;
        };
        let expected = match property.get("type") {
            Some(Value::String(value)) => Some(value.as_str()),
            Some(Value::Array(items)) => items
                .iter()
                .find_map(|item| item.as_str().filter(|name| *name != "null")),
            _ => None,
        };
        match expected {
            Some("string") => {
                if let Some(text) = scalar_text(value) {
                    coerced.insert(key.clone(), Value::String(text));
                }
            }
            Some("integer") => {
                if let Value::String(raw) = value
                    && let Ok(parsed) = raw.trim().parse::<i64>()
                {
                    coerced.insert(key.clone(), json!(parsed));
                }
            }
            Some("number") => {
                if let Value::String(raw) = value
                    && let Ok(parsed) = raw.trim().parse::<f64>()
                    && let Some(number) = serde_json::Number::from_f64(parsed)
                {
                    coerced.insert(key.clone(), Value::Number(number));
                }
            }
            Some("boolean") => {
                if let Value::String(raw) = value {
                    match raw.trim().to_ascii_lowercase().as_str() {
                        "true" => {
                            coerced.insert(key.clone(), Value::Bool(true));
                        }
                        "false" => {
                            coerced.insert(key.clone(), Value::Bool(false));
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    coerced
}

/// `str(value)` for the scalar JSON values the source accepts when a schema
/// declares a string: booleans render `true`/`false`, numbers keep their
/// textual form.
fn scalar_text(value: &Value) -> Option<String> {
    match value {
        Value::Bool(true) => Some("true".to_string()),
        Value::Bool(false) => Some("false".to_string()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

/// Build the response from one MCP `tools/call` result.
fn tool_call_response(call: mcp::ToolCall) -> ConnectorToolCallResponse {
    ConnectorToolCallResponse {
        content: call.content,
        structured_content: call.structured_content,
        is_error: call.is_error,
    }
}

/// Validate a successful call against its advertised output contract.
fn validate_output(schema: &Value, result: &Value) -> Result<(), mcp::McpError> {
    if schema.is_null() {
        return Ok(());
    }
    let validator = jsonschema::validator_for(schema)
        .map_err(|_| mcp::McpError::Transport("Invalid tool output schema".into()))?;
    let content = &result["structuredContent"];
    if content.is_null() || !validator.is_valid(content) {
        return Err(mcp::McpError::Transport(
            "Invalid structured tool result".into(),
        ));
    }
    Ok(())
}

#[test]
fn only_declared_output_schemas_require_structured_content() {
    let tools = json!({"tools":[{"name":"a","outputSchema":{"type":"object","required":["ok"]}},{"name":"b"}]});
    assert!(validate_output(&tools["tools"][0]["outputSchema"], &json!({})).is_err());
    assert!(
        validate_output(
            &tools["tools"][0]["outputSchema"],
            &json!({"structuredContent":{}})
        )
        .is_err()
    );
    assert!(
        validate_output(
            &tools["tools"][0]["outputSchema"],
            &json!({"structuredContent":{"ok":true}})
        )
        .is_ok()
    );
    assert!(validate_output(&tools["tools"][1]["outputSchema"], &json!({})).is_ok());
}

async fn mcp_failure<M>(
    mysql: &M,
    app: &ConnectorApp,
    user: &(impl apps::AppUser + Sync),
    attempted_access: Option<&str>,
    error: mcp::McpError,
) -> FastApiError
where
    M: Mysql,
{
    if matches!(error, mcp::McpError::Busy) {
        return FastApiError::detail(StatusCode::SERVICE_UNAVAILABLE, error.to_string());
    }
    tracing::error!(connector = %app.slug, %error, "connector tool call failed");
    let message = error.to_string();
    authorization_failure(mysql, app, user, attempted_access, &message)
        .await
        .unwrap_or_else(|| {
            FastApiError::detail(StatusCode::BAD_GATEWAY, tool_failure_detail(&message))
        })
}

/// `_mark_expired_on_auth_error`: a rejected credential expires exactly the
/// grant this request presented, then the caller reports 401. Applications
/// without OAuth and failures with no attributed grant return `None`.
async fn authorization_failure<M>(
    mysql: &M,
    app: &ConnectorApp,
    user: &(impl apps::AppUser + Sync),
    attempted_access: Option<&str>,
    message: &str,
) -> Option<FastApiError>
where
    M: Mysql,
{
    if app.auth_type == "none" || !is_auth_failure(message) {
        return None;
    }
    let attempted = attempted_access?;
    if let Ok(Some(row)) = db::find_connector_connection(mysql, &app.slug, user.user_id()).await {
        let _ =
            refresh::reject_credential_if_current(mysql, row.kinds_id, attempted, Some(message))
                .await;
    }
    Some(FastApiError::unauthorized(format!(
        "Connector '{}' requires authorization",
        app.slug
    )))
}

/// The source checks the failure text for an authorization marker.
fn is_auth_failure(message: &str) -> bool {
    let lowered = message.to_ascii_lowercase();
    ["401", "403", "unauthorized", "forbidden"]
        .iter()
        .any(|marker| lowered.contains(marker))
}

/// `_tool_failure_detail`: a safe, actionable summary for an upstream failure.
fn tool_failure_detail(message: &str) -> &'static str {
    let lowered = message.to_ascii_lowercase();
    if lowered.contains("certificate_verify_failed") || lowered.contains("self-signed certificate")
    {
        "Connector upstream TLS certificate verification failed"
    } else if lowered.contains("timeout") || lowered.contains("timed out") {
        "Connector upstream request timed out"
    } else if lowered.contains("connecterror") || lowered.contains("all connection attempts failed")
    {
        "Connector upstream connection failed"
    } else {
        "Connector tool execution failed"
    }
}

/// Map one `_server_config` failure to its source status.
fn session_error(slug: &str, error: SessionError) -> FastApiError {
    match error {
        SessionError::AuthorizationRequired => {
            FastApiError::unauthorized(format!("Connector '{slug}' requires authorization"))
        }
        SessionError::Crypto => FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            format!("Connector '{slug}' credential cannot be decrypted"),
        ),
        SessionError::Provider(_) => FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            format!("Connector '{slug}' token refresh is unavailable"),
        ),
        SessionError::Database(error) => database_error(error),
    }
}

/// A catalog or connection read that escapes the route renders the source's
/// unhandled-exception body.
fn database_error(error: impl std::fmt::Display) -> FastApiError {
    tracing::error!(%error, "connector tool call database read failed");
    FastApiError::unhandled()
}

/// Missing metadata in older summaries requires fresh discovery. Never guess risk hints.
fn cached_runtime_tools(
    app: &ConnectorApp,
    grant: &ConnectorConnection,
) -> Option<Vec<ConnectorTool>> {
    let mut result = Vec::new();
    for summary in &grant.tool_summaries {
        let raw = summary.raw_tool_name.as_ref()?;
        if !app.tool_allowlist.is_empty() && !app.tool_allowlist.contains(raw) {
            continue;
        }
        let metadata = summary.runtime_metadata.as_ref()?.to_value();
        let annotations = metadata.get("annotations")?;
        result.push(tool_from_upstream(
            app,
            &UpstreamTool {
                output_schema: None,
                name: raw.clone(),
                title: summary.title.clone(),
                description: Some(summary.description.clone()),
                input_schema: summary.input_schema.clone(),
                annotations: (!annotations.is_null()).then(|| annotations.clone().into()),
            },
        ));
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apps_installed::db::KindRow;
    use brz_json::OpaqueJson;
    use serde_json::Value;

    /// Recorded deployment MCP endpoint, assembled to avoid a bare
    /// public-domain literal in test code.
    const TEST_MCP_URL: &str = "http://mcp.example.invalid/mcp";

    fn app_row(id: i64, slug: &str, spec: Value) -> KindRow {
        KindRow {
            kinds_id: id,
            kinds_user_id: 0,
            kinds_kind: "ConnectorApp".to_string(),
            kinds_name: slug.to_string(),
            kinds_namespace: "system".to_string(),
            kinds_json: brz_mysql::Json(
                Value::Object(
                    [
                        (
                            "kind".to_string(),
                            Value::String("ConnectorApp".to_string()),
                        ),
                        ("spec".to_string(), spec),
                    ]
                    .into_iter()
                    .collect(),
                )
                .into(),
            ),
            kinds_is_active: true,
            kinds_created_at: chrono::NaiveDateTime::default(),
            kinds_updated_at: chrono::NaiveDateTime::default(),
        }
    }

    fn sites_app(allowlist: Value) -> ConnectorApp {
        let row = app_row(
            266184,
            "wegent-sites",
            serde_json::json!({
                "name": "Wegent Sites",
                "mcpUrl": TEST_MCP_URL,
                "enabled": true,
                "authType": "none",
                "transport": "streamable-http",
                "visibility": "all",
                "toolAllowlist": allowlist,
            }),
        );
        apps::row_to_app(&row)
    }

    fn upstream(name: &str) -> UpstreamTool {
        UpstreamTool {
            output_schema: None,
            name: name.to_string(),
            title: Some("Title".to_string()),
            description: Some("Description.".to_string()),
            input_schema: Some(OpaqueJson::from(serde_json::json!({
                "type": "object",
                "properties": {"project_id": {"type": "string"}},
                "required": ["project_id"],
                "additionalProperties": false,
            }))),
            annotations: Some(OpaqueJson::from(serde_json::json!({
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": false,
            }))),
        }
    }

    #[test]
    fn coerce_arguments_follows_the_source_rules() {
        let schema = serde_json::json!({
            "type": "object",
            "properties": {
                "label": {"type": "string"},
                "count": {"type": "integer"},
                "ratio": {"type": "number"},
                "enabled": {"type": "boolean"},
                "anything": {"type": ["null", "string"]},
            },
        });
        let arguments: Map<String, Value> = serde_json::from_value(serde_json::json!({
            "label": 20,
            "count": " 42 ",
            "ratio": "1.5",
            "enabled": " TRUE ",
            "anything": true,
            "undeclared": "keep",
        }))
        .unwrap();

        let coerced = coerce_arguments(Some(&schema), &arguments);
        assert_eq!(coerced.get("label"), Some(&Value::String("20".to_string())));
        assert_eq!(coerced.get("count"), Some(&serde_json::json!(42)));
        assert_eq!(coerced.get("ratio"), Some(&serde_json::json!(1.5)));
        assert_eq!(coerced.get("enabled"), Some(&Value::Bool(true)));
        // A union type drops "null" and uses "string".
        assert_eq!(
            coerced.get("anything"),
            Some(&Value::String("true".to_string()))
        );
        // Properties the schema does not declare are untouched.
        assert_eq!(
            coerced.get("undeclared"),
            Some(&Value::String("keep".to_string()))
        );
    }

    #[test]
    fn coerce_arguments_keeps_unparseable_or_absent_schema_arguments() {
        let unparseable: Map<String, Value> =
            serde_json::from_value(serde_json::json!({"count": "not-a-number"})).unwrap();
        let schema = serde_json::json!({
            "type": "object",
            "properties": {"count": {"type": "integer"}},
        });
        assert_eq!(
            coerce_arguments(Some(&schema), &unparseable).get("count"),
            Some(&Value::String("not-a-number".to_string()))
        );

        let arguments: Map<String, Value> =
            serde_json::from_value(serde_json::json!({"label": 7})).unwrap();
        // No schema, or a schema without `properties`, leaves arguments as-is.
        assert_eq!(coerce_arguments(None, &arguments), arguments);
        assert_eq!(
            coerce_arguments(Some(&serde_json::json!({"type": "object"})), &arguments),
            arguments
        );
    }

    #[test]
    fn tool_failure_detail_matches_the_source_markers() {
        assert_eq!(
            tool_failure_detail("certificate verify failed: self-signed certificate"),
            "Connector upstream TLS certificate verification failed"
        );
        assert_eq!(
            tool_failure_detail("upstream request timed out"),
            "Connector upstream request timed out"
        );
        assert_eq!(
            tool_failure_detail("ConnectError: all connection attempts failed"),
            "Connector upstream connection failed"
        );
        assert_eq!(
            tool_failure_detail("MCP server returned status 500"),
            "Connector tool execution failed"
        );
    }

    #[test]
    fn tool_from_upstream_matches_the_recorded_projection() {
        let app = sites_app(serde_json::json!([]));
        let tool = tool_from_upstream(&app, &upstream("get_capabilities"));
        assert_eq!(tool.name, "wegent-sites__get_capabilities");
        assert_eq!(tool.raw_tool_name, "get_capabilities");
        assert_eq!(tool.connector_id, "wegent-sites");
        assert_eq!(tool.connector_slug, "wegent-sites");
        assert_eq!(tool.connector_name, "Wegent Sites");
        assert_eq!(tool.app_id, 266184);
        assert_eq!(tool.app_slug, "wegent-sites");
        assert_eq!(tool.app_name, "Wegent Sites");
        assert_eq!(tool.source_transport, "streamable-http");
        assert!(tool.model_visible);
        assert_eq!(
            serde_json::to_string(&tool.risk_hints).unwrap(),
            r#"{"destructive":false,"open_world":false}"#
        );
        assert_eq!(
            serde_json::to_value(tool.input_schema).unwrap(),
            serde_json::json!({
                "type": "object",
                "properties": {"project_id": {"type": "string"}},
                "required": ["project_id"],
                "additionalProperties": false,
            })
        );
        assert_eq!(
            serde_json::to_string(&tool.annotations.unwrap()).unwrap(),
            r#"{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}"#
        );
    }

    #[test]
    fn tool_from_upstream_defaults_missing_schema_and_hints() {
        let app = sites_app(serde_json::json!([]));
        let bare = UpstreamTool {
            output_schema: None,
            name: "bare".to_string(),
            title: None,
            description: None,
            input_schema: None,
            annotations: None,
        };
        let tool = tool_from_upstream(&app, &bare);
        assert_eq!(tool.title, None);
        assert_eq!(tool.description, "");
        assert_eq!(
            tool.input_schema.to_raw_value().get(),
            r#"{"type":"object","properties":{}}"#
        );
        assert!(tool.annotations.is_none());
        assert_eq!(serde_json::to_string(&tool.risk_hints).unwrap(), "{}");
    }

    #[test]
    fn allowlist_filters_by_raw_tool_name() {
        let app = sites_app(serde_json::json!(["list_sites"]));
        let allowlist = &app.tool_allowlist;
        assert!(allowlist.contains(&"list_sites".to_string()));
        assert!(!allowlist.contains(&"create_site".to_string()));
    }
}
