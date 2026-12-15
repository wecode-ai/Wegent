// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Optional task authentication and FastMCP request guards.
use crate::{protocol, transport};
use std::sync::OnceLock;
use std::{borrow::Cow, collections::BTreeSet, ops::Deref};

use brz_http_server::{Response, StatusCode};
use serde_json::Value;
use wegent_backend_config::{AuthConfig, ConfigError, optional_env_or_dotenv};
use wegent_identity::jwt_compat::TaskTokenValidationError;
use wegent_identity::task_token::{extract_token_from_header, verify_mcp_task_token};
use wegent_python_compat::json_compat::{python_str, python_strip};

static SETTINGS: OnceLock<Option<McpSecurity>> = OnceLock::new();

/// Observe the optional task identity before the SSE transport validates headers.
fn authenticate_task_authorization(
    auth: &AuthConfig,
    authorization: Option<&str>,
) -> Result<Option<Value>, TaskTokenValidationError> {
    let Some(token) = authorization.and_then(extract_token_from_header) else {
        return Ok(None);
    };
    match verify_mcp_task_token(auth, token) {
        Ok((claims, key_index)) => {
            if key_index > 0 {
                tracing::info!(key_index, "JWT verified with legacy secret key");
            }
            tracing::debug!(
                task_id = ?claims["task_id"].as_i64(),
                subtask_id = ?claims["subtask_id"].as_i64(),
                user_id = ?claims["user_id"].as_i64(),
                "MCP task token authenticated"
            );
            return Ok(Some(claims));
        }
        Err(TaskTokenValidationError::Invalid) => {
            tracing::warn!("MCP task token is invalid");
        }
        Err(error) => {
            tracing::error!("MCP task token has an invalid timestamp type");
            return Err(error);
        }
    }
    Ok(None)
}

#[derive(Default)]
pub struct McpSecurity {
    hosts: Allowlist,
    origins: Allowlist,
}

impl McpSecurity {
    pub fn initialize() {
        SETTINGS.get_or_init(|| match Self::from_env() {
            Ok(settings) => Some(settings),
            Err(error) => {
                tracing::error!(%error, "Invalid MCP transport configuration");
                None
            }
        });
    }

    pub fn configured() -> Option<&'static Self> {
        Self::initialize();
        SETTINGS.get().and_then(Option::as_ref)
    }

    fn from_env() -> Result<Self, ConfigError> {
        const ENABLE: &str = "MCP_ENABLE_DNS_REBINDING_PROTECTION";
        let enabled = optional_env_or_dotenv(ENABLE).map(|value| value.to_ascii_lowercase());
        match enabled.as_deref() {
            None | Some("0" | "false" | "f" | "no" | "n" | "off") => Ok(Self::default()),
            Some("1" | "true" | "t" | "yes" | "y" | "on") => Ok(Self::from_allowlists(
                optional_env_or_dotenv("MCP_ALLOWED_HOSTS").as_deref(),
                optional_env_or_dotenv("MCP_ALLOWED_ORIGINS").as_deref(),
            )),
            Some(_) => Err(ConfigError::Invalid(ENABLE)),
        }
    }

    pub fn from_allowlists(hosts: Option<&str>, origins: Option<&str>) -> Self {
        Self {
            hosts: Allowlist::parse(hosts),
            origins: Allowlist::parse(origins),
        }
    }

    pub fn reject(&self, host: Option<&str>, origin: Option<&str>) -> Option<Response> {
        // FastMCP enables protection only when a host allowlist is configured.
        if self.hosts.exact.is_empty() && self.hosts.wildcard.is_empty() {
            return None;
        }
        if !host.is_some_and(|value| self.hosts.contains(value)) {
            return Some(Response::owned_bytes(
                StatusCode::MISDIRECTED_REQUEST,
                "Invalid Host header",
            ));
        }
        if origin.is_some_and(|value| !value.is_empty() && !self.origins.contains(value)) {
            return Some(Response::owned_bytes(
                StatusCode::FORBIDDEN,
                "Invalid Origin header",
            ));
        }
        None
    }
}

#[derive(Default)]
struct Allowlist {
    exact: BTreeSet<String>,
    wildcard: BTreeSet<String>,
}

impl Allowlist {
    fn parse(value: Option<&str>) -> Self {
        let value = value.unwrap_or_default();
        let entries = serde_json::from_str::<Vec<Value>>(value)
            .map(|values| values.iter().map(python_str).collect::<Vec<_>>())
            .unwrap_or_else(|_| value.split(',').map(str::to_owned).collect());
        let mut allowlist = Self::default();
        for entry in entries
            .iter()
            .map(|entry| python_strip(entry))
            .filter(|entry| !entry.is_empty())
        {
            if let Some(prefix) = entry.strip_suffix(":*") {
                // Preserve literal matches as well as the SDK's prefix matches.
                allowlist.wildcard.insert(prefix.to_owned());
            }
            allowlist.exact.insert(entry);
        }
        allowlist
    }

    fn contains(&self, value: &str) -> bool {
        !value.is_empty()
            && (self.exact.contains(value)
                || value
                    .match_indices(':')
                    .any(|(index, _)| self.wildcard.contains(&value[..index])))
    }
}

pub struct McpHeader<'a>(Cow<'a, str>);

impl<'a> brz_http_server::FromHeader<'a> for McpHeader<'a> {
    fn from_header(value: &'a [u8]) -> Result<Self, brz_http_server::ExtractError> {
        // Starlette exposes request headers as Latin-1 strings.
        let value = if value.is_ascii() {
            Cow::Borrowed(str::from_utf8(value).expect("ASCII header"))
        } else {
            Cow::Owned(value.iter().copied().map(char::from).collect())
        };
        Ok(Self(value))
    }
}

impl Deref for McpHeader<'_> {
    type Target = str;

    fn deref(&self) -> &Self::Target {
        self.0.as_ref()
    }
}

pub fn open_stream(
    auth: &AuthConfig,
    authorization: Option<&str>,
    host: Option<&str>,
    accept: Option<&str>,
    protocol_version: Option<&str>,
    last_event_id: Option<&str>,
    origin: Option<&str>,
) -> Response {
    if authenticate_task_authorization(auth, authorization).is_err() {
        return transport::source_cors(internal_server_error(), origin);
    }
    let Some(security) = McpSecurity::configured() else {
        return transport::source_cors(internal_server_error(), origin);
    };
    stream_response(
        security,
        host,
        accept,
        protocol_version,
        last_event_id,
        origin,
    )
}

#[allow(clippy::result_large_err)]
pub fn validate_post(
    auth: &AuthConfig,
    authorization: Option<&str>,
    host: Option<&str>,
    origin: Option<&str>,
    content_type: Option<&str>,
) -> Result<Option<Value>, Response> {
    let claims = authenticate_task_authorization(auth, authorization)
        .map_err(|_| internal_server_error())?;
    // The SDK applies this prefix check before host/origin and JSON-RPC framing.
    if !content_type
        .and_then(|v| v.get(..transport::CONTENT_TYPE_JSON.len()))
        .is_some_and(|v| v.eq_ignore_ascii_case(transport::CONTENT_TYPE_JSON))
    {
        return Err(Response::owned_bytes(
            StatusCode::BAD_REQUEST,
            "Invalid Content-Type header",
        ));
    }
    let security = McpSecurity::configured().ok_or_else(internal_server_error)?;
    if let Some(rejection) = security.reject(host, origin) {
        return Err(rejection);
    }
    Ok(claims)
}

pub fn stream_response(
    security: &McpSecurity,
    host: Option<&str>,
    accept: Option<&str>,
    protocol_version: Option<&str>,
    last_event_id: Option<&str>,
    origin: Option<&str>,
) -> Response {
    let response = if let Some(rejection) = security.reject(host, origin) {
        rejection
    } else if !transport::accepts_sse(accept) {
        transport::json_response(
            StatusCode::NOT_ACCEPTABLE,
            protocol::server_error_body(
                protocol::INVALID_REQUEST,
                "Not Acceptable: Client must accept text/event-stream",
            ),
        )
    } else if !protocol::protocol_version_supported(protocol_version) {
        transport::unsupported_protocol_version(protocol_version)
    } else if last_event_id.is_some_and(|id| !id.is_empty()) {
        // With no event store, the SDK returns without starting a response.
        // The mounted Starlette app renders that as a plain-text 500.
        internal_server_error()
    } else {
        transport::sse_stream_response()
    };
    transport::source_cors(response, origin)
}

fn internal_server_error() -> Response {
    Response::owned_bytes(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
        .content_type("text/plain; charset=utf-8")
}
