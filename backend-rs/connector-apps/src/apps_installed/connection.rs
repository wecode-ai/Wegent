// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Runtime view of one user's stored connector authorization.
//!
//! Ports `app/services/connector_connections.py::ConnectorConnection` and
//! `ConnectorConnectionService.response`: the `ConnectorConnection` Kind stores
//! the OAuth status and encrypted tokens in `spec`, and a stored expiry that is
//! at or before the current UTC time turns a `connected` status into
//! `expired`.
use chrono::{NaiveDateTime, Timelike, Utc};
use serde::Deserialize;
use serde_json::Value;

use crate::{personal_credentials, sensitive_data::CryptoError};

use super::db::KindRow;
use super::models::{ConnectionResponse, ToolSummary};

/// `connector_runtime.TOOL_CACHE_TTL_SECONDS`: how long a discovered surface
/// stays fresh before the next listing rediscovers it.
const TOOL_CACHE_TTL_SECONDS: i64 = 600;

/// `spec["toolSummaries"]` entries written by the Python connector runtime
/// after a successful discovery; they keep expired connections visible.
#[brz_json::model]
#[derive(Debug, Deserialize)]
struct CachedToolSummary {
    /// `summary["name"] or f"{slug}__{rawName}"`; older caches may omit it.
    #[serde(default, deserialize_with = "brz_json::adapters::null_as_default")]
    name: String,
    title: Option<String>,
    #[serde(default, deserialize_with = "brz_json::adapters::null_as_default")]
    description: String,
    #[serde(default, rename = "rawToolName")]
    raw_tool_name: Option<String>,
    /// `summary["inputSchema"]`: kept so a cached surface can still drive a
    /// tool call.
    #[serde(default, rename = "inputSchema")]
    input_schema: Option<brz_json::OpaqueJson>,
    #[serde(default, rename = "runtimeMetadata")]
    runtime_metadata: Option<brz_json::OpaqueJson>,
}

/// Parsed `spec` of one `ConnectorConnection` Kind (`_row_to_connection`).
#[brz_json::model]
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct ConnectionSpec {
    #[serde(rename = "connectorAppSlug")]
    connector_app_slug: Option<String>,
    #[serde(rename = "personalBinding")]
    personal_binding: Option<personal_credentials::Binding>,
    #[serde(rename = "oauthDisconnectId")]
    generation: Option<String>,
    /// `str(spec.get("status") or "disconnected")`.
    #[serde(deserialize_with = "brz_json::adapters::null_as_default")]
    status: String,
    /// `spec.get("externalAccountName")`.
    #[serde(rename = "externalAccountName")]
    external_account_name: Option<String>,
    /// `list(spec.get("grantedScopes") or [])`.
    #[serde(
        rename = "grantedScopes",
        deserialize_with = "brz_json::adapters::null_as_default"
    )]
    granted_scopes: Vec<String>,
    /// `spec.get("expiresAt")`; only a string can parse into a datetime.
    #[serde(rename = "expiresAt")]
    expires_at: Option<String>,
    /// `str(spec.get("accessTokenEncrypted") or "")`.
    #[serde(
        rename = "accessTokenEncrypted",
        deserialize_with = "brz_json::adapters::null_as_default"
    )]
    access_token_encrypted: String,
    /// `spec.get("refreshTokenEncrypted")`: `None` when null or absent.
    #[serde(rename = "refreshTokenEncrypted")]
    refresh_token_encrypted: Option<String>,
    #[serde(rename = "oauthRegistrationId")]
    oauth_registration_id: Option<brz_json::OpaqueJson>,
    /// `spec.get("tokenType") or "bearer"`.
    #[serde(
        rename = "tokenType",
        deserialize_with = "brz_json::adapters::null_as_default"
    )]
    token_type: String,
    /// `spec.get("toolSummaries")`: the last successful tool discovery cache.
    #[serde(
        rename = "toolSummaries",
        default,
        deserialize_with = "brz_json::adapters::null_as_default"
    )]
    tool_summaries: Vec<CachedToolSummary>,
    /// `spec.get("toolsDiscoveredAt")`; only a string can parse into a datetime.
    #[serde(rename = "toolsDiscoveredAt")]
    tools_discovered_at: Option<String>,
    /// `spec.get("lastError")`: either a message string or an object carrying
    /// a `message` member (`record_tool_error`).
    #[serde(rename = "lastError", default)]
    last_error: Option<brz_json::OpaqueJson>,
}

#[derive(Debug, Default, Deserialize)]
struct ConnectionDocument {
    #[serde(default)]
    spec: Option<ConnectionSpec>,
}

/// `ConnectorConnection`: the authorization state one user has for one app.
#[derive(Debug)]
pub(crate) struct ConnectorConnection {
    pub(crate) slug: String,
    pub(crate) personal_revision: Option<String>,
    /// `status` after `str(... or "disconnected")`.
    pub status: String,
    pub external_account_name: Option<String>,
    pub granted_scopes: Vec<String>,
    /// Recorded expiry parsed from the ISO-8601 `expiresAt` member.
    pub expires_at: Option<NaiveDateTime>,
    pub access_token_encrypted: String,
    /// `ConnectorConnection.refresh_token_encrypted`.
    pub refresh_token_encrypted: Option<String>,
    pub oauth_registration_id: Option<i64>,
    /// `ConnectorConnection.token_type`.
    pub token_type: String,
    /// Cached tool summaries from the last successful discovery.
    pub tool_summaries: Vec<ToolSummary>,
    /// `ConnectorConnection.tools_discovered_at`.
    pub tools_discovered_at: Option<NaiveDateTime>,
    /// `ConnectorConnection.last_error`: the extracted failure message.
    pub last_error: Option<String>,
    pub last_error_at: Option<NaiveDateTime>,
}

pub enum ConnectorCredentialError {
    Lookup,
    NotConnected,
    Expired,
    Decryption(CryptoError),
    Unavailable,
}

/// Reads an active grant for callers that use the stored access token without refreshing it.
pub async fn connected_access_token(
    mysql: &impl brz_mysql::Mysql,
    slug: &str,
    user_id: i64,
) -> Result<String, ConnectorCredentialError> {
    let row = if slug == "github" {
        super::db::find_connector_connection(mysql, slug, user_id).await
    } else {
        super::db::find_bound_app_connection(mysql, slug, user_id, None).await
    }
    .map_err(|_| ConnectorCredentialError::Lookup)?
    .ok_or(ConnectorCredentialError::NotConnected)?;
    let connection = ConnectorConnection::from_row(&row);
    if connection.status != "connected" {
        return Err(ConnectorCredentialError::NotConnected);
    }
    if is_expired(&connection) {
        return Err(ConnectorCredentialError::Expired);
    }
    let token = connection
        .access_token()
        .map_err(ConnectorCredentialError::Decryption)?;
    if token.is_empty() {
        return Err(ConnectorCredentialError::Unavailable);
    }
    Ok(token)
}

impl ConnectorConnection {
    /// `_row_to_connection`: decode one `ConnectorConnection` kinds row.
    pub(crate) fn from_row(row: &KindRow) -> Self {
        Self::decode(row, None)
    }

    pub(crate) fn for_app(row: &KindRow, app: &super::service::ConnectorApp, user_id: i64) -> Self {
        Self::decode(row, Some((app, user_id)))
    }

    fn decode(row: &KindRow, context: Option<(&super::service::ConnectorApp, i64)>) -> Self {
        let mut spec = row
            .kinds_json
            .0
            .project::<ConnectionDocument>()
            .and_then(|document| document.spec)
            .unwrap_or_default();
        let generation = spec.generation.take().unwrap_or_default();
        let personal = context.filter(|(app, _)| personal_credentials::managed(app));
        let personal_authorized = personal.is_some_and(|(app, user_id)| {
            spec.personal_binding.as_ref().is_some_and(|binding| {
                spec.token_type == "personal"
                    && !generation.is_empty()
                    && spec.connector_app_slug.as_deref() == Some(app.slug.as_str())
                    && !spec.access_token_encrypted.is_empty()
                    && spec.refresh_token_encrypted.is_none()
                    && spec.oauth_registration_id.is_none()
                    && spec.expires_at.is_none()
                    && binding.matches(app, user_id, row)
            })
        });
        // Never expose a stale account, tool cache or secret through another
        // auth mode. Keep the generation so a fresh form can replace the grant.
        if !personal_authorized && (spec.personal_binding.is_some() || personal.is_some()) {
            spec = ConnectionSpec::default();
        }
        let (last_error, last_error_at) = parse_last_error(spec.last_error.as_ref());
        Self {
            slug: row.kinds_name.clone(),
            personal_revision: personal.map(|(app, user_id)| {
                personal_credentials::revision(app, user_id, Some(&generation))
            }),
            status: if spec.status.is_empty() {
                "disconnected".to_string()
            } else {
                spec.status
            },
            external_account_name: spec.external_account_name,
            granted_scopes: spec.granted_scopes,
            expires_at: spec.expires_at.as_deref().and_then(parse_expires_at),
            access_token_encrypted: spec.access_token_encrypted,
            refresh_token_encrypted: spec
                .refresh_token_encrypted
                .filter(|value| !value.is_empty()),
            oauth_registration_id: spec
                .oauth_registration_id
                .as_ref()
                .and_then(|value| value.project::<i64>())
                .filter(|id| *id > 0),
            token_type: if spec.token_type.is_empty() {
                "bearer".to_string()
            } else {
                spec.token_type
            },
            tool_summaries: spec
                .tool_summaries
                .into_iter()
                .map(|tool| ToolSummary {
                    name: tool.name,
                    title: tool.title,
                    description: tool.description,
                    raw_tool_name: tool.raw_tool_name,
                    input_schema: tool.input_schema,
                    runtime_metadata: tool.runtime_metadata,
                })
                .collect(),
            tools_discovered_at: spec
                .tools_discovered_at
                .as_deref()
                .and_then(parse_expires_at),
            last_error,
            last_error_at,
        }
    }

    /// `ConnectorConnection.access_token`: decrypt the stored credential.
    ///
    /// `decrypt_sensitive_data` echoes the ciphertext back when the configured
    /// key cannot read it; sending that as a bearer token only produces an
    /// upstream 401, so it answers `""` and the caller reports a configuration
    /// fault rather than a missing grant.
    pub(crate) fn access_token(&self) -> Result<String, crate::sensitive_data::CryptoError> {
        let decrypted =
            crate::sensitive_data::decrypt_sensitive_data(&self.access_token_encrypted)?;
        Ok(if decrypted == self.access_token_encrypted {
            String::new()
        } else if let Some(revision) = &self.personal_revision {
            personal_credentials::open_fields(&decrypted, revision)?
        } else {
            decrypted
        })
    }

    /// `ConnectorConnection.refresh_token`: the decrypted refresh token, or
    /// `None` when the configured key cannot read the stored ciphertext.
    pub(crate) fn refresh_token(&self) -> Option<String> {
        let encrypted = self.refresh_token_encrypted.as_deref()?;
        let decrypted = crate::sensitive_data::decrypt_sensitive_data(encrypted).ok()?;
        (!decrypted.is_empty() && decrypted != encrypted).then_some(decrypted)
    }

    /// `_cached_tools`: the cached tool surface while it is still fresh, or
    /// `None` when discovery has to run again.
    pub(crate) fn fresh_directory(&self) -> bool {
        self.last_error.is_none()
            && !self.tool_summaries.is_empty()
            && self.tools_discovered_at.is_some_and(|at| {
                // Spread active refreshes over minutes 8–10 without background polling.
                let age = Utc::now().naive_utc() - at;
                age >= chrono::TimeDelta::zero()
                    && age
                        <= chrono::TimeDelta::seconds(
                            TOOL_CACHE_TTL_SECONDS
                                - at.and_utc().timestamp_subsec_micros() as i64 % 121,
                        )
            })
    }

    pub(crate) fn cached_tool_entries(
        &self,
        slug: &str,
        allowlist: &[String],
    ) -> Option<Vec<Value>> {
        if !self.fresh_directory() {
            return None;
        }
        Some(
            self.tool_summaries
                .iter()
                .filter_map(|summary| {
                    let raw_name = summary
                        .raw_tool_name
                        .as_deref()
                        .filter(|name| !name.is_empty())?;
                    if !allowlist.is_empty() && !allowlist.iter().any(|tool| tool == raw_name) {
                        return None;
                    }
                    let name = wegent_protocol::connector::qualify_tool(slug, raw_name);
                    let mut entry = serde_json::json!({
                        "name": name,
                        "description": summary.description,
                        "inputSchema": summary
                            .input_schema
                            .as_ref()
                            .map(brz_json::OpaqueJson::to_value)
                            .unwrap_or_else(default_input_schema),
                    });
                    if let Some(title) = summary.title.as_deref().filter(|title| !title.is_empty())
                    {
                        entry["title"] = Value::String(title.to_string());
                    }
                    Some(entry)
                })
                .collect(),
        )
    }
}

/// `{"type": "object", "properties": {}}`: the schema the source substitutes
/// for a tool that declares none.
pub(crate) fn default_input_schema() -> Value {
    serde_json::json!({"type": "object", "properties": {}})
}

/// `ConnectorConnectionService.is_usable`: a connected grant, or an expired one
/// whose stored refresh token can still renew it.
pub(crate) fn is_usable(connection: Option<&ConnectorConnection>) -> bool {
    let Some(connection) = connection else {
        return false;
    };
    match response(Some(connection)).status.as_str() {
        "connected" => true,
        // Stored authorization and decryption readiness are different states.
        // Let session setup report an unreadable credential as a configuration
        // fault rather than silently turning it into missing authorization.
        "expired" => has_oauth_client(connection) && connection.refresh_token_encrypted.is_some(),
        _ => false,
    }
}

pub(crate) fn has_oauth_client(connection: &ConnectorConnection) -> bool {
    connection.slug == "github" || connection.oauth_registration_id.is_some()
}

pub(crate) fn has_current_binding(connection: &ConnectorConnection) -> bool {
    has_oauth_client(connection)
        || (connection.personal_revision.is_some() && connection.token_type == "personal")
}

fn is_expired(connection: &ConnectorConnection) -> bool {
    !has_current_binding(connection)
        || connection.expires_at.is_some_and(|at| {
            let now = Utc::now();
            at <= now.naive_utc()
        })
}

/// `_parse_last_error`: an object's non-empty `message`, or a non-empty string.
fn parse_last_error(
    value: Option<&brz_json::OpaqueJson>,
) -> (Option<String>, Option<NaiveDateTime>) {
    let Some(value) = value else {
        return (None, None);
    };
    if let Some(message) = value.project::<String>() {
        return ((!message.is_empty()).then_some(message), None);
    }
    let Some(object) = value.project::<LastErrorMessage>() else {
        return (None, None);
    };
    (
        object.message.filter(|message| !message.is_empty()),
        object.at.as_deref().and_then(parse_expires_at),
    )
}

#[derive(Debug, serde::Deserialize)]
struct LastErrorMessage {
    message: Option<String>,
    at: Option<String>,
}

/// Normalize timezone-aware stored timestamps to naive UTC, as in _parse_timestamp.
fn parse_expires_at(raw: &str) -> Option<NaiveDateTime> {
    if raw.is_empty() {
        return None;
    }
    let normalized = raw.replace('Z', "+00:00");
    let parsed = if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(&normalized) {
        parsed.naive_utc()
    } else {
        NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S%.f").ok()?
    };
    // Python datetimes discard fractional digits below microsecond precision.
    parsed.with_nanosecond(parsed.nanosecond() / 1_000 * 1_000)
}

/// Pydantic's naive-datetime wire form (`2026-10-16T09:01:23.898264`).
pub(crate) fn render_datetime(value: NaiveDateTime) -> String {
    let format = if value.nanosecond() < 1_000 {
        "%Y-%m-%dT%H:%M:%S"
    } else {
        "%Y-%m-%dT%H:%M:%S%.6f"
    };
    value.format(format).to_string()
}

/// `ConnectorConnectionService.response`: a missing connection answers
/// `disconnected`; a stored `connected` status past its expiry answers
/// `expired`.
pub(crate) fn response(connection: Option<&ConnectorConnection>) -> ConnectionResponse {
    let Some(connection) = connection else {
        return ConnectionResponse {
            status: "disconnected".to_string(),
            external_account_name: None,
            granted_scopes: Vec::new(),
            expires_at: None,
            last_error: None,
            last_discovered_at: None,
            tool_count: 0,
        };
    };
    let mut status = connection.status.clone();
    if status == "connected" && is_expired(connection) {
        status = "expired".to_string();
    }
    ConnectionResponse {
        status,
        external_account_name: connection.external_account_name.clone(),
        granted_scopes: connection.granted_scopes.clone(),
        expires_at: connection.expires_at.map(render_datetime),
        last_error: connection.last_error.clone(),
        last_discovered_at: connection.tools_discovered_at.map(render_datetime),
        tool_count: connection.tool_summaries.len(),
    }
}

#[cfg(test)]
mod tests {
    use chrono::{Duration, Utc};
    use serde_json::Value;

    use super::*;
    use crate::sensitive_data::encrypt_sensitive_data;

    fn row(spec: Value) -> KindRow {
        KindRow {
            kinds_id: 1892924,
            kinds_user_id: 2230,
            kinds_kind: "ConnectorConnection".to_string(),
            kinds_name: "dingtalk-mcp-generic".to_string(),
            kinds_namespace: "system".to_string(),
            kinds_json: brz_mysql::Json(
                Value::Object(
                    [
                        (
                            "kind".to_string(),
                            Value::String("ConnectorConnection".to_string()),
                        ),
                        ("spec".to_string(), spec),
                    ]
                    .into_iter()
                    .collect(),
                )
                .into(),
            ),
            kinds_is_active: true,
            kinds_created_at: NaiveDateTime::default(),
            kinds_updated_at: NaiveDateTime::default(),
        }
    }

    fn iso(value: NaiveDateTime) -> String {
        value.format("%Y-%m-%dT%H:%M:%S%.f").to_string()
    }

    #[test]
    fn stored_offsets_are_normalized_before_comparing_and_rendering() {
        let connection = ConnectorConnection::from_row(&row(serde_json::json!({
            "expiresAt": "2026-10-16T01:01:23.898264+08:00",
            "toolsDiscoveredAt": "2026-10-15T13:01:23.898264-04:00",
        })));
        let view = response(Some(&connection));
        assert_eq!(
            view.expires_at.as_deref(),
            Some("2026-10-15T17:01:23.898264")
        );
        assert_eq!(view.last_discovered_at, view.expires_at);
    }

    #[test]
    fn decodes_the_stored_spec() {
        let connection = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "expiresAt": "2026-10-16T09:01:23.898264",
            "tokenType": "Bearer",
            "grantedScopes": ["user"],
            "accessTokenEncrypted": "***",
        })));
        assert_eq!(connection.status, "connected");
        assert_eq!(connection.granted_scopes, vec!["user".to_string()]);
        assert_eq!(
            connection.expires_at.map(iso).as_deref(),
            Some("2026-10-16T09:01:23.898264")
        );
        assert_eq!(connection.token_type, "Bearer");
        // `decrypt_sensitive_data` passes "***" through unchanged, so the
        // source's `access_token()` reads it as no credential either.
        assert_eq!(connection.access_token().unwrap(), "");
    }

    #[test]
    fn defaults_missing_spec_members() {
        let connection = ConnectorConnection::from_row(&row(serde_json::json!({})));
        assert_eq!(connection.status, "disconnected");
        assert!(connection.granted_scopes.is_empty());
        assert_eq!(connection.expires_at, None);
        assert_eq!(connection.access_token().unwrap(), "");
    }

    #[test]
    fn a_stored_expiry_turns_connected_into_expired() {
        let expired = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "oauthRegistrationId": 42,
            "expiresAt": iso(Utc::now().naive_utc() - Duration::days(2)),
        })));
        assert_eq!(response(Some(&expired)).status, "expired");

        let connected = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "oauthRegistrationId": 42,
            "expiresAt": iso(Utc::now().naive_utc() + Duration::hours(1)),
        })));
        assert_eq!(response(Some(&connected)).status, "connected");
    }

    #[test]
    fn missing_connection_is_disconnected() {
        let view = response(None);
        assert_eq!(view.status, "disconnected");
        assert!(view.granted_scopes.is_empty());
        assert_eq!(view.expires_at, None);
    }

    #[test]
    fn response_renders_stored_expiry_with_python_microsecond_precision() {
        let cases = [
            (
                "2025-08-09T03:04:05.123456789",
                "2025-08-09T03:04:05.123456",
            ),
            ("2025-08-09T03:04:05.123", "2025-08-09T03:04:05.123000"),
            ("2025-08-09T03:04:05.000000999", "2025-08-09T03:04:05"),
            ("2025-08-09T03:04:05", "2025-08-09T03:04:05"),
        ];
        for (stored, expected) in cases {
            let connection = ConnectorConnection::from_row(&row(serde_json::json!({
                "status": "expired",
                "expiresAt": stored,
            })));

            assert_eq!(
                response(Some(&connection)).expires_at.as_deref(),
                Some(expected),
                "stored {stored}",
            );
        }
    }

    #[test]
    fn response_forwards_the_recorded_view() {
        let expires_at = "2099-08-09T03:04:05.123456";
        let connection = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "oauthRegistrationId": 42,
            "expiresAt": expires_at,
            "externalAccountName": "chenbo",
            "grantedScopes": ["user"],
        })));
        let view = response(Some(&connection));
        assert_eq!(view.status, "connected");
        assert_eq!(view.external_account_name.as_deref(), Some("chenbo"));
        assert_eq!(view.expires_at.as_deref(), Some(expires_at));
    }

    #[test]
    fn response_carries_the_discovery_state() {
        let discovered_at = "2025-08-09T03:04:05.123456";
        let connection = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "toolsDiscoveredAt": discovered_at,
            "lastError": {"message": "upstream unavailable", "at": discovered_at},
            "toolSummaries": [
                {"name": "dws__list", "title": null, "description": "d", "rawToolName": "list"}
            ],
        })));
        let view = response(Some(&connection));

        assert_eq!(view.last_error.as_deref(), Some("upstream unavailable"));
        assert_eq!(view.last_discovered_at.as_deref(), Some(discovered_at));
        assert_eq!(view.tool_count, 1);
    }

    #[test]
    fn last_error_accepts_a_bare_string_and_ignores_empty_values() {
        let message = ConnectorConnection::from_row(&row(serde_json::json!({
            "lastError": "boom",
        })));
        assert_eq!(message.last_error.as_deref(), Some("boom"));

        let empty = ConnectorConnection::from_row(&row(serde_json::json!({
            "lastError": "",
        })));
        assert_eq!(empty.last_error, None);

        let cleared = ConnectorConnection::from_row(&row(serde_json::json!({
            "lastError": null,
        })));
        assert_eq!(cleared.last_error, None);

        let shape = ConnectorConnection::from_row(&row(serde_json::json!({
            "lastError": {"message": ""},
        })));
        assert_eq!(shape.last_error, None);
    }

    fn cached(discovered_at: String) -> ConnectorConnection {
        ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "toolsDiscoveredAt": discovered_at,
            "toolSummaries": [
                {
                    "name": "dingtalk__list",
                    "title": "List",
                    "description": "List bases",
                    "rawToolName": "list",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                {"name": "dingtalk__delete", "rawToolName": "delete"},
            ],
        })))
    }

    /// `_cached_tools`: a fresh surface is served without another discovery.
    #[test]
    fn a_fresh_cache_is_served() {
        let entries = cached(iso(Utc::now().naive_utc()))
            .cached_tool_entries("dingtalk", &[])
            .expect("fresh cache");

        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["name"], serde_json::json!("dingtalk__list"));
        assert_eq!(entries[0]["title"], serde_json::json!("List"));
        assert_eq!(
            entries[0]["inputSchema"],
            serde_json::json!({"type": "object", "properties": {}})
        );
        // A summary without a schema still exposes the source's default.
        assert_eq!(
            entries[1]["inputSchema"],
            serde_json::json!({"type": "object", "properties": {}})
        );
    }

    /// `TOOL_CACHE_TTL_SECONDS`: an older surface must be rediscovered.
    #[test]
    fn a_stale_cache_is_ignored() {
        let stale = iso(Utc::now().naive_utc() - Duration::seconds(TOOL_CACHE_TTL_SECONDS + 1));
        assert!(cached(stale).cached_tool_entries("dingtalk", &[]).is_none());
    }

    /// The administrator's allowlist still bounds a cached surface.
    #[test]
    fn a_cached_surface_respects_the_allowlist() {
        let entries = cached(iso(Utc::now().naive_utc()))
            .cached_tool_entries("dingtalk", &["list".to_string()])
            .expect("fresh cache");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["name"], serde_json::json!("dingtalk__list"));
    }

    /// `_cached_tools` derives the name from the slug when a summary omits it.
    #[test]
    fn a_summary_without_a_name_uses_the_app_slug() {
        let connection = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "toolsDiscoveredAt": iso(Utc::now().naive_utc()),
            "toolSummaries": [{"rawToolName": "list"}],
        })));
        let entries = connection
            .cached_tool_entries("dingtalk", &[])
            .expect("fresh cache");

        assert_eq!(entries[0]["name"], serde_json::json!("dingtalk__list"));
    }

    /// An expired grant stays usable while a refresh token can renew it, and
    /// stops being usable once that token is gone.
    #[test]
    fn is_usable_keeps_an_expired_grant_with_a_refresh_token() {
        crate::sensitive_data::use_test_key();
        let expired: ConnectorConnection = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "oauthRegistrationId": 42,
            "expiresAt": "2020-01-01T00:00:00",
            "accessTokenEncrypted": encrypt_sensitive_data("access").unwrap(),
            "refreshTokenEncrypted": encrypt_sensitive_data("refresh").unwrap(),
        })));
        assert_eq!(response(Some(&expired)).status, "expired");
        assert!(is_usable(Some(&expired)));

        let without_refresh = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "oauthRegistrationId": 42,
            "expiresAt": "2020-01-01T00:00:00",
            "accessTokenEncrypted": encrypt_sensitive_data("access").unwrap(),
        })));
        assert!(!is_usable(Some(&without_refresh)));
        assert!(!is_usable(None));
        for invalid_id in [
            serde_json::json!(null),
            serde_json::json!(0),
            serde_json::json!(-1),
            serde_json::json!("42"),
        ] {
            let unbound = ConnectorConnection::from_row(&row(serde_json::json!({
                "status": "connected",
                "oauthRegistrationId": invalid_id,
                "refreshTokenEncrypted": "legacy-token",
                "externalAccountName": "previous-account",
            })));
            let view = response(Some(&unbound));
            assert_eq!(view.status, "expired");
            assert_eq!(
                view.external_account_name.as_deref(),
                Some("previous-account")
            );
            assert!(!is_usable(Some(&unbound)));
        }

        let unreadable = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "oauthRegistrationId": 42,
            "expiresAt": "2020-01-01T00:00:00",
            "accessTokenEncrypted": encrypt_sensitive_data("access").unwrap(),
            "refreshTokenEncrypted": "unreadable",
        })));
        assert!(is_usable(Some(&unreadable)));
        assert!(unreadable.refresh_token().is_none());
    }

    /// A ciphertext the key cannot read is missing, not a credential to send.
    #[test]
    fn undecryptable_credentials_read_as_empty() {
        crate::sensitive_data::use_test_key();
        let stored = ConnectorConnection::from_row(&row(serde_json::json!({
            "status": "connected",
            "accessTokenEncrypted": "bm90LWEtcmVhbC1jaXBoZXJ0ZXh0",
            "refreshTokenEncrypted": "bm90LWEtcmVhbC1jaXBoZXJ0ZXh0",
        })));
        assert_eq!(stored.access_token().unwrap(), "");
        assert_eq!(stored.refresh_token(), None);
    }
}
