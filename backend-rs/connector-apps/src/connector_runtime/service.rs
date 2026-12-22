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
    user: &UserRow,
) -> Result<Vec<ConnectorTool>, FastApiError>
where
    M: Mysql,
{
    let mut tools = Vec::new();
    for app in connected {
        if app.transport == "http" {
            // `_http_tools`: inline `httpTools` definitions filtered by the
            // administrator allowlist, projected exactly like the MCP entry.
            match crate::apps_installed::http_tools::definitions(app) {
                Ok(definitions) => {
                    for tool in definitions {
                        if !app.tool_allowlist.is_empty()
                            && !app.tool_allowlist.contains(&tool.name)
                        {
                            continue;
                        }
                        tools.push(ConnectorTool {
                            name: wegent_protocol::connector::qualify_tool(&app.slug, &tool.name),
                            title: None,
                            description: tool.description,
                            input_schema: tool
                                .input_schema
                                .as_ref()
                                .filter(|schema| schema.is_nonempty_object())
                                .cloned()
                                .unwrap_or_else(default_input_schema),
                            annotations: None,
                            connector_id: app.slug.clone(),
                            connector_slug: app.slug.clone(),
                            connector_name: app.name.clone(),
                            raw_tool_name: tool.name,
                            model_visible: true,
                            risk_hints: RiskHints {
                                destructive: Some(matches!(
                                    tool.method.to_ascii_uppercase().as_str(),
                                    "DELETE" | "PUT" | "PATCH"
                                )),
                                open_world: Some(true),
                            },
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
            continue;
        }
        // `_upstream_tools` wraps `_server_config` and session failures into a
        // 502 `HTTPException`, which `list_tools` skips.
        let row = if app.auth_type == "none" {
            None
        } else {
            db::find_connector_connection(mysql, &app.slug, user.users_id)
                .await
                .map_err(|_| FastApiError::internal())?
        };
        let (headers, attempted_access) = match apps::session_headers(mysql, app, user).await {
            Ok(headers) => headers,
            Err(error) => {
                refresh::record_session_error(mysql, row.as_ref(), &error).await;
                tracing::warn!(
                    connector = %app.slug,
                    %error,
                    "skipping unavailable connector during tool discovery"
                );
                continue;
            }
        };
        let upstream =
            match mcp::list_tools_for_transport(&app.transport, &app.mcp_url, &headers).await {
                Ok(upstream) => upstream,
                // `except HTTPException`: an app whose discovery failed is
                // skipped with a warning, not reported to the caller.
                Err(error) => {
                    refresh::record_directory_error(
                        mysql,
                        row.as_ref(),
                        attempted_access.as_deref(),
                        &error,
                    )
                    .await;
                    tracing::warn!(
                        connector = %app.slug,
                        %error,
                        "skipping unavailable connector during tool discovery"
                    );
                    continue;
                }
            };
        let allowlist = &app.tool_allowlist;
        for tool in upstream {
            if !allowlist.is_empty() && !allowlist.contains(&tool.name) {
                continue;
            }
            tools.push(tool_from_upstream(app, &tool));
        }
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
    if !apps::is_visible(&app, user) {
        return Err(FastApiError::not_found(APP_NOT_FOUND));
    }
    // `_require_tool_enabled`: an empty allowlist enables every tool.
    if !app.tool_allowlist.is_empty()
        && !app
            .tool_allowlist
            .iter()
            .any(|tool| tool.as_str() == upstream_name)
    {
        return Err(FastApiError::forbidden(TOOL_DISABLED));
    }
    // `_server_config`: provider headers plus the caller's credential and user
    // context. For `auth_type == "none"` this performs no connection read.
    let (headers, attempted_access) = match apps::session_headers(mysql, &app, user).await {
        Ok(session) => session,
        Err(error) => return Err(session_error(&app.slug, error)),
    };
    if app.transport == "http" {
        call_http_tool(
            mysql,
            &app,
            user,
            upstream_name,
            arguments,
            &headers,
            attempted_access.as_deref(),
        )
        .await
    } else {
        call_mcp_tool(
            mysql,
            &app,
            user,
            upstream_name,
            arguments,
            &headers,
            attempted_access.as_deref(),
        )
        .await
    }
}

/// `ConnectorRuntimeService.call_tool`'s inline HTTP branch
/// (`_http_tool_definition` + `_call_http_tool`).
async fn call_http_tool<M>(
    mysql: &M,
    app: &ConnectorApp,
    user: &UserRow,
    upstream_name: &str,
    arguments: &Map<String, Value>,
    headers: &[(String, String)],
    attempted_access: Option<&str>,
) -> Result<ConnectorToolCallResponse, FastApiError>
where
    M: Mysql,
{
    let definitions = http_tools::definitions(app).map_err(|error| {
        tracing::error!(connector = %app.slug, %error, "connector HTTP tool configuration is invalid");
        FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Connector HTTP tool configuration is invalid",
        )
    })?;
    let Some(definition) = definitions
        .iter()
        .find(|tool| tool.name.as_str() == upstream_name)
    else {
        return Err(FastApiError::not_found(TOOL_NOT_FOUND));
    };
    match http_tools::call(app, definition, &Value::Object(arguments.clone()), headers).await {
        Ok(call) => Ok(tool_call_response(call)),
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

/// `ConnectorRuntimeService.call_tool`'s MCP branch: `_cached_input_schema`,
/// the `_mcp_session` handshake, `_known_tool_names`, `_find_tool` when the
/// surface is not cached, argument coercion, then `tools/call`.
async fn call_mcp_tool<M>(
    mysql: &M,
    app: &ConnectorApp,
    user: &UserRow,
    upstream_name: &str,
    arguments: &Map<String, Value>,
    headers: &[(String, String)],
    attempted_access: Option<&str>,
) -> Result<ConnectorToolCallResponse, FastApiError>
where
    M: Mysql,
{
    // The cached schema read happens before the session opens, matching the
    // source's `_cached_input_schema` call site.
    let cached_schema = cached_input_schema(mysql, app, user, upstream_name).await?;
    let mut session = match mcp::McpSession::open(&app.transport, &app.mcp_url, headers).await {
        Ok(session) => session,
        Err(error) => return Err(mcp_failure(mysql, app, user, attempted_access, error).await),
    };
    // `_known_tool_names` runs inside the open session, after the handshake.
    let known = known_tool_names(mysql, app, user).await?;
    let cached = known.iter().any(|name| name.as_str() == upstream_name);
    let (tool_name, schema) = if cached {
        // The cached surface already proved this tool exists; skip `tools/list`.
        (upstream_name.to_string(), cached_schema)
    } else {
        let found = match mcp::find_tool(&mut session, upstream_name).await {
            Ok(tool) => tool,
            Err(error) => {
                return Err(mcp_failure(mysql, app, user, attempted_access, error).await);
            }
        };
        let Some(tool) = found else {
            return Err(FastApiError::not_found(TOOL_NOT_FOUND));
        };
        let schema = tool
            .input_schema
            .as_ref()
            .map(brz_json::OpaqueJson::to_value)
            .or(cached_schema);
        (tool.name, schema)
    };
    let coerced = coerce_arguments(schema.as_ref(), arguments);
    let result = match session
        .request(
            "tools/call",
            Some(json!({"name": tool_name, "arguments": Value::Object(coerced)})),
        )
        .await
    {
        Ok(result) => result,
        Err(error) => return Err(mcp_failure(mysql, app, user, attempted_access, error).await),
    };
    // A cached input surface skips discovery. The Python MCP session
    // still obtains output schemas after a successful first call.
    if cached && result["isError"] != true {
        let listing = match session.request("tools/list", None).await {
            Ok(listing) => listing,
            Err(error) => return Err(mcp_failure(mysql, app, user, attempted_access, error).await),
        };
        if let Err(error) = validate_output(&listing, upstream_name, &result) {
            return Err(mcp_failure(mysql, app, user, attempted_access, error).await);
        }
    }
    Ok(tool_call_response(mcp::ToolCall::from_result(&result)))
}

/// `_cached_input_schema`: the cached `inputSchema` of one upstream tool, only
/// when the stored summary exists and its schema is a JSON object.
async fn cached_input_schema<M>(
    mysql: &M,
    app: &ConnectorApp,
    user: &UserRow,
    upstream_name: &str,
) -> Result<Option<Value>, FastApiError>
where
    M: Mysql,
{
    let Some(row) = db::find_connector_connection(mysql, &app.slug, user.users_id)
        .await
        .map_err(database_error)?
    else {
        return Ok(None);
    };
    let connection = ConnectorConnection::from_row(&row);
    for summary in &connection.tool_summaries {
        if summary.raw_tool_name.as_deref() == Some(upstream_name) {
            return Ok(summary
                .input_schema
                .as_ref()
                .map(brz_json::OpaqueJson::to_value)
                .filter(|schema| schema.is_object()));
        }
    }
    Ok(None)
}

/// `_known_tool_names`: the upstream names the cached surface already contains.
async fn known_tool_names<M>(
    mysql: &M,
    app: &ConnectorApp,
    user: &UserRow,
) -> Result<Vec<String>, FastApiError>
where
    M: Mysql,
{
    let Some(row) = db::find_connector_connection(mysql, &app.slug, user.users_id)
        .await
        .map_err(database_error)?
    else {
        return Ok(Vec::new());
    };
    let connection = ConnectorConnection::from_row(&row);
    Ok(connection
        .tool_summaries
        .iter()
        .filter_map(|summary| {
            summary
                .raw_tool_name
                .clone()
                .filter(|name| !name.is_empty())
        })
        .collect())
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
fn validate_output(listing: &Value, name: &str, result: &Value) -> Result<(), mcp::McpError> {
    let tools = listing["tools"]
        .as_array()
        .ok_or_else(|| mcp::McpError::Transport("Invalid tools/list result".into()))?;
    let Some(schema) = tools
        .iter()
        .find(|tool| tool["name"] == name)
        .and_then(|tool| tool.get("outputSchema"))
        .filter(|v| !v.is_null())
    else {
        return Ok(());
    };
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
    assert!(validate_output(&tools, "a", &json!({})).is_err());
    assert!(validate_output(&tools, "a", &json!({"structuredContent":{}})).is_err());
    assert!(validate_output(&tools, "a", &json!({"structuredContent":{"ok":true}})).is_ok());
    assert!(validate_output(&tools, "b", &json!({})).is_ok());
}

async fn mcp_failure<M>(
    mysql: &M,
    app: &ConnectorApp,
    user: &UserRow,
    attempted_access: Option<&str>,
    error: mcp::McpError,
) -> FastApiError
where
    M: Mysql,
{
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
    user: &UserRow,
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
    if let Ok(Some(row)) = db::find_connector_connection(mysql, &app.slug, user.users_id).await {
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
