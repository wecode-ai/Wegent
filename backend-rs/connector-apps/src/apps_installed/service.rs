// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Service logic for `GET /api/apps/installed`.
//!
//! Ports `installed_apps` plus the pieces of
//! `app/services/connector_apps.py` and
//! `app/services/connector_runtime.py` it exercises:
//! `list_visible_apps` (enabled + role visibility), `user_response`
//! (connection view), `_connected_apps`, and `list_tools` (MCP discovery per
//! streamable-http app with `toolAllowlist` filtering).
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Instant;

use brz_mysql::{Mysql, MysqlError, MysqlResult};
use serde::Deserialize;

use brz_json::FieldState as _;
use brz_json::{JsonProjection, OpaqueJson};

use super::connection::{self, ConnectorConnection};
use super::db::{self, KindRow, UserRow};

use super::models::{InstalledApp, InstalledResponse, ToolSummary, connected_no_auth};

/// Runtime view of one connector app (`ConnectorApp` dataclass).
#[derive(Debug, Clone)]
pub struct ConnectorApp {
    pub(crate) id: i64,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub(crate) icon_url: Option<String>,
    pub(crate) enabled: bool,
    /// An enabled deployment that policy has suspended still needs an
    /// explicit deactivation to invalidate its stored grants permanently.
    pub(crate) activation_suspended: bool,
    pub(crate) imported: Option<std::sync::Arc<crate::profiles::Profile>>,
    pub(crate) visibility: String,
    pub(crate) allowed_roles: Vec<String>,
    pub(crate) auth_type: String,
    pub(crate) oauth_epoch: String,
    pub(crate) transport: String,
    pub(crate) mcp_url: String,
    pub tool_loading_mode: String,
    /// `spec["keywords"]` filtered to non-empty stripped strings.
    pub(crate) keywords: Vec<String>,
    pub(crate) tool_allowlist: Vec<String>,
    /// `spec["providerHeadersEncrypted"]`; the administrator view decrypts it.
    pub(crate) provider_headers_encrypted: Option<String>,
    pub(crate) forward_user_context_headers: bool,
    /// `list(spec.get("httpTools") or [])`; the administrator view echoes it.
    pub(crate) http_tools: Vec<OpaqueJson>,
    pub(crate) created_at: chrono::NaiveDateTime,
    pub(crate) updated_at: chrono::NaiveDateTime,
}

/// The `spec` object of one `kinds` row (`ConnectorAppService._spec`).
///
/// Every field decodes like the source's `spec.get(key) or default` chain:
/// missing and `null` use field defaults. Wrong string/list shapes reject
/// the typed projection, causing `from_row` to use the whole-spec default.
#[brz_json::model]
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct AppSpec {
    #[serde(rename = "pieceProfile")]
    #[json(presence, lenient)]
    piece_profile: OpaqueJson,
    #[serde(rename = "oauthClientEpoch")]
    oauth_epoch: serde_json::Value,
    #[serde(deserialize_with = "brz_json::adapters::null_as_default")]
    name: String,
    #[serde(deserialize_with = "brz_json::adapters::null_as_default")]
    description: String,
    #[serde(rename = "iconUrl")]
    icon_url: Option<String>,
    enabled: Option<bool>,
    #[serde(deserialize_with = "brz_json::adapters::null_as_default")]
    visibility: String,
    #[serde(
        rename = "allowedRoles",
        deserialize_with = "brz_json::adapters::null_as_default"
    )]
    allowed_roles: Vec<String>,
    #[serde(
        rename = "authType",
        deserialize_with = "brz_json::adapters::null_as_default"
    )]
    auth_type: String,
    /// `spec.get("oauthScope")`, echoed as-is by the administrator view.
    #[serde(rename = "oauthScope")]
    oauth_scope: Option<String>,
    /// `spec.get("oauthClientEncrypted")`: the administrator view only reads
    /// its truthiness.
    #[serde(rename = "oauthClientEncrypted")]
    #[json(presence, lenient)]
    oauth_client_encrypted: serde_json::Value,
    /// `spec.get("oauthClientRegistered")`, ORed with the encrypted client.
    #[serde(rename = "oauthClientRegistered")]
    #[json(presence, lenient)]
    oauth_client_registered: serde_json::Value,
    #[serde(deserialize_with = "brz_json::adapters::null_as_default")]
    transport: String,
    #[serde(
        rename = "mcpUrl",
        deserialize_with = "brz_json::adapters::null_as_default"
    )]
    mcp_url: String,
    #[serde(
        rename = "toolLoadingMode",
        deserialize_with = "brz_json::adapters::null_as_default"
    )]
    tool_loading_mode: String,
    /// `spec.get("keywords")`: only an array is kept; `row_to_app` filters its
    /// entries like `[keyword.strip() for keyword in ... if isinstance(str)]`.
    #[serde(rename = "keywords")]
    #[json(presence, lenient)]
    keywords: Vec<OpaqueJson>,
    #[serde(
        rename = "toolAllowlist",
        deserialize_with = "brz_json::adapters::null_as_default"
    )]
    tool_allowlist: Vec<String>,
    /// `spec.get("providerHeadersEncrypted")`: only a string is kept.
    #[serde(rename = "providerHeadersEncrypted")]
    #[json(presence, lenient)]
    provider_headers_encrypted: String,
    /// `bool(spec.get("forwardUserContextHeaders", False))`: only a JSON
    /// boolean is truthy here.
    #[serde(rename = "forwardUserContextHeaders")]
    #[json(presence, lenient)]
    forward_user_context_headers: bool,
    /// `list(spec.get("httpTools") or [])`: a JSON array of opaque tool
    /// definitions is kept, every other shape is empty.
    #[serde(rename = "httpTools")]
    #[json(presence, lenient)]
    http_tools: Vec<OpaqueJson>,
}

#[derive(Debug, Default, Deserialize)]
struct AppDocument {
    #[serde(default)]
    spec: Option<AppSpec>,
}

impl AppSpec {
    /// Decode the `spec` object of a `kinds` row (`_spec`); a missing or
    /// non-object `spec` decodes to all defaults.
    fn from_row(row: &KindRow) -> Self {
        row.kinds_json
            .0
            .project::<AppDocument>()
            .and_then(|document| document.spec)
            .unwrap_or_default()
    }
}

/// One tool discovered for a connector (`ConnectorRuntimeService.list_tools`
/// output projection).
#[derive(Debug)]
struct ConnectorTool {
    name: String,
    title: Option<String>,
    description: String,
    raw_tool_name: String,
}

/// Convert one `kinds` row to a `ConnectorApp` like `_row_to_app`.
pub fn row_to_app(row: &KindRow) -> ConnectorApp {
    let spec = AppSpec::from_row(row);
    let mut app = ConnectorApp {
        id: row.kinds_id,
        oauth_epoch: if json_truthy(&spec.oauth_epoch) {
            wegent_python_compat::json_compat::python_str(&spec.oauth_epoch)
        } else {
            String::new()
        },
        slug: row.kinds_name.clone(),
        // `str(spec.get("name") or row.name)`: an empty spec name falls back
        // to the slug.
        name: if spec.name.is_empty() {
            row.kinds_name.clone()
        } else {
            spec.name
        },
        description: spec.description,
        icon_url: spec.icon_url,
        // `bool(spec.get("enabled", True))`.
        enabled: spec.enabled.unwrap_or(true),
        activation_suspended: false,
        imported: spec
            .piece_profile
            .into_value()
            .as_ref()
            .and_then(|value| crate::profiles::snapshot(value, &row.kinds_kind)),
        // `str(spec.get("visibility") or "all")`.
        visibility: if spec.visibility.is_empty() {
            "all".to_string()
        } else {
            spec.visibility
        },
        allowed_roles: spec.allowed_roles,
        // `str(spec.get("authType") or "none")`.
        auth_type: if spec.auth_type.is_empty() {
            "none".to_string()
        } else {
            spec.auth_type
        },
        // `str(spec.get("transport") or "streamable-http")`.
        transport: if spec.transport.is_empty() {
            "streamable-http".to_string()
        } else {
            spec.transport
        },
        mcp_url: spec.mcp_url,
        tool_loading_mode: if matches!(spec.tool_loading_mode.as_str(), "lazy" | "skill") {
            "lazy".to_string()
        } else {
            "static".to_string()
        },
        keywords: spec
            .keywords
            .into_value()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|keyword| keyword.project::<String>())
            .map(|keyword| crate::json_compat::python_strip(&keyword))
            .filter(|keyword| !keyword.is_empty())
            .collect(),
        tool_allowlist: spec.tool_allowlist,
        provider_headers_encrypted: spec.provider_headers_encrypted.into_value(),
        forward_user_context_headers: spec
            .forward_user_context_headers
            .into_value()
            .unwrap_or(false),
        http_tools: spec.http_tools.into_value().unwrap_or_default(),
        created_at: row.kinds_created_at,
        updated_at: row.kinds_updated_at,
    };
    if app.enabled && crate::profiles::managed(&app) && crate::profiles::binding(&app).is_none() {
        app.enabled = false;
        app.activation_suspended = true;
    }
    app
}

/// The OAuth members of the administrator connector view
/// (`ConnectorAppService.admin_response`).
pub struct OAuthAdminFields {
    pub oauth_scope: Option<String>,
    pub oauth_client_registered: bool,
}

/// Project `spec["oauthScope"]` and
/// `bool(spec["oauthClientEncrypted"] or spec["oauthClientRegistered"])` from
/// the raw stored row, which is where the source's `admin_response` reads them.
pub fn oauth_admin_fields(row: &KindRow) -> OAuthAdminFields {
    let spec = AppSpec::from_row(row);
    let encrypted = spec.oauth_client_encrypted.into_value();
    let registered = spec.oauth_client_registered.into_value();
    OAuthAdminFields {
        oauth_scope: spec.oauth_scope,
        oauth_client_registered: encrypted.as_ref().is_some_and(json_truthy)
            || registered.as_ref().is_some_and(json_truthy),
    }
}

/// Python truthiness for a decoded JSON value.
fn json_truthy(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Null => false,
        serde_json::Value::Bool(flag) => *flag,
        serde_json::Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        serde_json::Value::String(text) => !text.is_empty(),
        serde_json::Value::Array(items) => !items.is_empty(),
        serde_json::Value::Object(fields) => !fields.is_empty(),
    }
}

/// Minimal user identity read by connector visibility, grant lookup, and
/// upstream user-context forwarding.
pub(crate) trait AppUser {
    fn user_id(&self) -> i64;
    fn user_name(&self) -> &str;
    fn role(&self) -> &str;
}

impl AppUser for UserRow {
    fn user_id(&self) -> i64 {
        self.users_id
    }

    fn user_name(&self) -> &str {
        &self.users_user_name
    }

    fn role(&self) -> &str {
        &self.users_role
    }
}

impl AppUser for crate::auth::UserRow {
    fn user_id(&self) -> i64 {
        i64::from(self.id)
    }

    fn user_name(&self) -> &str {
        &self.user_name
    }

    fn role(&self) -> &str {
        &self.role
    }
}

pub(crate) fn list_visible_apps<'a, U: AppUser + ?Sized>(
    apps: &'a [ConnectorApp],
    user: &U,
) -> Vec<&'a ConnectorApp> {
    apps.iter()
        .filter(|app| is_visible_for_role(app, user.role()))
        .collect()
}

pub(crate) fn is_visible(app: &ConnectorApp, user: &UserRow) -> bool {
    is_visible_for_role(app, user.role())
}

pub(crate) fn is_visible_for_role(app: &ConnectorApp, role: &str) -> bool {
    app.enabled
        && (app.visibility == "all" || app.allowed_roles.iter().any(|allowed| allowed == role))
}

pub(super) async fn credential_row<M: Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    user_id: i64,
) -> MysqlResult<Option<KindRow>> {
    if crate::profiles::managed(app) {
        db::current_grant::load_managed(mysql, app, user_id).await
    } else if app.slug == "github" {
        db::find_connector_connection(mysql, &app.slug, user_id).await
    } else {
        db::find_bound_app_connection(mysql, &app.slug, user_id, Some((app.id, &app.mcp_url))).await
    }
}

pub(crate) struct Grant {
    pub row: KindRow,
    pub connection: ConnectorConnection,
}

impl Grant {
    pub(crate) fn fresh_for(&self, app: &ConnectorApp) -> bool {
        fresh_surface(&self.connection, app)
    }
}

pub(crate) fn fresh_surface(connection: &ConnectorConnection, app: &ConnectorApp) -> bool {
    connection.fresh_directory()
            // Compare the same database revision on both sides. MySQL DATETIME
            // may use local time, while toolsDiscoveredAt is always UTC.
            && connection.tool_summaries.first()
                .and_then(|summary| summary.runtime_metadata.as_ref())
                .is_some_and(|metadata| {
                    let metadata = metadata.to_value();
                    metadata["appId"].as_i64() == Some(app.id)
                        && metadata["appUpdatedAt"].as_str() == Some(app.updated_at.to_string().as_str())
                })
            && connection::response(Some(connection)).status == "connected"
}

pub(crate) type Grants = HashMap<String, Grant>;

/// Batch the catalog projection only. Before sending credentials upstream the
/// runtime still checks the current registration, app epoch and resource atomically.
pub(crate) async fn grants<'a, M: Mysql>(
    mysql: &M,
    apps: impl Iterator<Item = &'a ConnectorApp>,
    user_id: i64,
) -> MysqlResult<Grants> {
    let by_slug: BTreeMap<_, _> = apps
        .filter(|app| app.auth_type != "none")
        .map(|app| (app.slug.as_str(), app))
        .collect();
    let requested = by_slug
        .values()
        .map(|app| (app.slug.as_str(), crate::personal_credentials::managed(app)));
    let rows = db::list_connector_connections(mysql, user_id, requested).await?;
    let mut grants: Grants = rows
        .into_iter()
        .filter_map(|row| {
            let app = by_slug.get(row.kinds_name.as_str())?;
            if row.kinds_user_id != user_id
                || (!row.kinds_is_active && !crate::personal_credentials::managed(app))
            {
                return None;
            }
            let connection = ConnectorConnection::for_app(&row, app, user_id);
            Some((row.kinds_name.clone(), Grant { connection, row }))
        })
        .collect();
    let owners = db::binding_owners(
        mysql,
        grants
            .values()
            .filter(|g| g.connection.slug != "github")
            .filter_map(|g| g.connection.oauth_registration_id),
    )
    .await?;
    for (slug, grant) in &mut grants {
        if slug == "github" {
            continue;
        }
        let app = by_slug[slug.as_str()];
        grant.connection.oauth_registration_id =
            grant.connection.oauth_registration_id.filter(|id| {
                owners
                    .get(id)
                    .is_some_and(|(owner, epoch)| *owner == app.id && *epoch == app.oauth_epoch)
            });
    }
    Ok(grants)
}

pub(crate) fn available(app: &ConnectorApp, grants: &Grants) -> bool {
    app.auth_type == "none" || connection::is_usable(grants.get(&app.slug).map(|g| &g.connection))
}

/// Resolve usable grants for task construction in at most two queries.
pub(crate) async fn available_app_ids<'a, M: Mysql>(
    mysql: &M,
    apps: impl Iterator<Item = &'a ConnectorApp>,
    user_id: i64,
) -> MysqlResult<HashSet<i64>> {
    let apps: Vec<_> = apps.collect();
    let grants = grants(mysql, apps.iter().copied(), user_id).await?;
    Ok(apps
        .into_iter()
        .filter(|app| available(app, &grants))
        .map(|app| app.id)
        .collect())
}

/// `_connected_apps`: the visible apps whose connection view is `connected`.
/// Every authorization lookup completes before tool discovery starts, exactly
/// like the source's separate `_connected_apps` pass.
pub(crate) async fn connected_apps<'a, M>(
    mysql: &M,
    apps: &'a [ConnectorApp],
    user: &UserRow,
) -> MysqlResult<Vec<&'a ConnectorApp>>
where
    M: Mysql,
{
    connected_apps_for(mysql, apps, user).await
}

async fn connected_apps_for<'a, M, U>(
    mysql: &M,
    apps: &'a [ConnectorApp],
    user: &U,
) -> MysqlResult<Vec<&'a ConnectorApp>>
where
    M: Mysql,
    U: AppUser + Sync + ?Sized,
{
    let visible = list_visible_apps(apps, user);
    let available = available_app_ids(mysql, visible.iter().copied(), user.user_id()).await?;
    Ok(visible
        .into_iter()
        .filter(|app| available.contains(&app.id))
        .collect())
}

/// One `_server_config` failure. `_upstream_tools` converts every one of
/// these into its 502 wrapper, which `list_tools` then skips.
#[derive(Debug)]
pub(crate) enum SessionError {
    /// The connection lookup failed.
    Database(MysqlError),
    /// `_get_encryption_key` could not resolve a usable key/IV.
    Crypto,
    /// The app is not connected or carries no access token.
    AuthorizationRequired,
    /// The provider is unavailable; the stored grant has not been revoked.
    Provider(String),
}

impl std::fmt::Display for SessionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Database(error) => write!(formatter, "connection lookup failed: {error}"),
            Self::Crypto => formatter.write_str("connector credential cannot be decrypted"),
            Self::AuthorizationRequired => {
                formatter.write_str("connector authorization is unavailable")
            }
            Self::Provider(message) => {
                write!(formatter, "connector token refresh failed: {message}")
            }
        }
    }
}

impl SessionError {
    /// Only an unavailable or explicitly rejected grant requires authorization.
    /// Provider outages and environment faults must remain retryable errors.
    pub(crate) fn from_refresh(error: super::refresh::RefreshError) -> Self {
        match error {
            super::refresh::RefreshError::Database(error) => Self::Database(error),
            super::refresh::RefreshError::Crypto(_) => Self::Crypto,
            super::refresh::RefreshError::Provider(message)
            | super::refresh::RefreshError::ProviderUncertain(message) => Self::Provider(message),
            _ => Self::AuthorizationRequired,
        }
    }
}

/// `_server_config` session headers for the authenticated caller.
///
/// The source starts from `_decrypt_json(app.provider_headers_encrypted)`,
/// adds `Authorization: Bearer <decrypted access token>` for authorized apps,
/// and then always adds the caller's user context headers, forwarding them on
/// every request of the MCP session.
pub(crate) async fn session_headers<M>(
    mysql: &M,
    app: &ConnectorApp,
    user: &(impl AppUser + Sync),
) -> Result<(Vec<(String, String)>, Option<String>), SessionError>
where
    M: Mysql,
{
    session_for_call(mysql, app, user)
        .await
        .map(|session| (session.headers, session.attempted_access))
}

pub(crate) struct CallSession {
    pub headers: Vec<(String, String)>,
    pub attempted_access: Option<String>,
    pub grant: Option<Grant>,
}

/// Scoped discovery requires a usable credential, but never needs to build
/// outbound headers for the local HTTP action directory.
pub(crate) async fn scoped_grants(
    mysql: &impl Mysql,
    app: &ConnectorApp,
    user_id: i64,
) -> Result<Grants, SessionError> {
    provider_headers(app)?;
    let mut grants = Grants::new();
    if app.auth_type != "none" {
        let (grant, _) = verified_grant(mysql, app, user_id).await?;
        grants.insert(app.slug.clone(), grant);
    } else {
        verify_activation(mysql, app, user_id, None).await?;
    }
    Ok(grants)
}

// Local actions have no grant. A personal credential, when required, must
// still be the same grant that supplied the outbound request headers.
pub(crate) async fn verify_activation(
    mysql: &impl Mysql,
    app: &ConnectorApp,
    user_id: i64,
    grant: Option<&Grant>,
) -> Result<(), SessionError> {
    if !crate::profiles::managed(app) {
        return Ok(());
    }
    let credential = match (app.auth_type.as_str(), grant) {
        ("none", None) => None,
        ("bearer", Some(grant)) => Some((
            grant.row.kinds_id,
            grant
                .connection
                .personal_revision
                .as_deref()
                .ok_or(SessionError::AuthorizationRequired)?,
        )),
        _ => return Err(SessionError::AuthorizationRequired),
    };
    if !db::current_grant::visible_activation(mysql, app, user_id, credential)
        .await
        .map_err(SessionError::Database)?
    {
        return Err(SessionError::AuthorizationRequired);
    }
    Ok(())
}

async fn verified_grant(
    mysql: &impl Mysql,
    app: &ConnectorApp,
    user_id: i64,
) -> Result<(Grant, String), SessionError> {
    let row = credential_row(mysql, app, user_id)
        .await
        .map_err(SessionError::Database)?;
    let mut connection = row
        .as_ref()
        .map(|row| ConnectorConnection::for_app(row, app, user_id));
    if let Some(stored) = connection
        .as_ref()
        .filter(|stored| connection::has_oauth_client(stored))
    {
        if !stored.access_token_encrypted.is_empty()
            && stored
                .access_token()
                .map_err(|_| SessionError::Crypto)?
                .is_empty()
        {
            return Err(SessionError::Crypto);
        }
        if stored.refresh_token_encrypted.is_some() && stored.refresh_token().is_none() {
            return Err(SessionError::Crypto);
        }
    }
    // `_server_config` renews an expired grant before the upstream call.
    if connection
        .as_ref()
        .is_some_and(|stored| connection::response(Some(stored)).status == "expired")
    {
        if app.auth_type != "oauth2" {
            return Err(SessionError::AuthorizationRequired);
        }
        let started = Instant::now();
        match super::refresh::refresh_observed(mysql, app, user_id, row.as_ref()).await {
            Ok(refreshed) => {
                refreshed.log(&app.slug, "automatic", started);
                connection = Some(refreshed.connection);
            }
            Err(error) => {
                tracing::warn!(
                    connector = %app.slug,
                    request_id = crate::request_id().as_deref(),
                    failure = error.kind(),
                    trigger = "automatic",
                    "connector grant refresh failed"
                );
                return Err(SessionError::from_refresh(error));
            }
        }
    }
    let connection = connection.ok_or(SessionError::AuthorizationRequired)?;
    if connection::response(Some(&connection)).status != "connected" {
        return Err(SessionError::AuthorizationRequired);
    }
    let access_token = connection
        .access_token()
        .map_err(|_| SessionError::Crypto)?;
    if access_token.is_empty() {
        // A stored ciphertext the configured key cannot read is an
        // environment fault, not a missing grant.
        return Err(if connection.access_token_encrypted.is_empty() {
            SessionError::AuthorizationRequired
        } else {
            SessionError::Crypto
        });
    }

    let row = row.ok_or(SessionError::AuthorizationRequired)?;
    Ok((Grant { row, connection }, access_token))
}

pub(crate) async fn session_for_call<M, U>(
    mysql: &M,
    app: &ConnectorApp,
    user: &U,
) -> Result<CallSession, SessionError>
where
    M: Mysql,
    U: AppUser + Sync + ?Sized,
{
    let mut authenticated = None;
    let mut attempted_access = None;
    let mut headers = provider_headers(app)?;
    if app.auth_type == "none" {
        verify_activation(mysql, app, user.user_id(), None).await?;
    } else {
        let (grant, access_token) = verified_grant(mysql, app, user.user_id()).await?;
        // Pair the ciphertext with the exact bearer token placed in `headers`.
        // A lookup after the request could observe a newer grant instead.
        attempted_access = Some(grant.connection.access_token_encrypted.clone());
        let authorization = if crate::personal_credentials::profile(app).is_some() {
            use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
            format!(
                "WegentFields {}",
                URL_SAFE_NO_PAD.encode(access_token.as_bytes())
            )
        } else {
            format!("Bearer {access_token}")
        };
        insert_header(&mut headers, "Authorization", authorization);
        authenticated = Some(grant);
    }
    if !crate::oauth::personal::custom(&app.slug) && !crate::profiles::managed(app) {
        insert_header(
            &mut headers,
            "X-Wegent-Username",
            user.user_name().to_string(),
        );
        insert_header(&mut headers, "X-Wegent-User-Id", user.user_id().to_string());
    }
    Ok(CallSession {
        headers,
        attempted_access,
        grant: authenticated,
    })
}

/// `_decrypt_json(app.provider_headers_encrypted)`: the decrypted JSON object's
/// string-valued entries. `""` answers no headers; an undecryptable payload
/// keeps its stored text, which then fails JSON parsing and also answers none.
fn provider_headers(app: &ConnectorApp) -> Result<Vec<(String, String)>, SessionError> {
    let Some(value) = app
        .provider_headers_encrypted
        .as_deref()
        .filter(|value| !value.is_empty())
    else {
        return Ok(Vec::new());
    };
    let decrypted =
        crate::sensitive_data::decrypt_sensitive_data(value).map_err(|_| SessionError::Crypto)?;
    let body = if decrypted.is_empty() {
        "{}"
    } else {
        decrypted.as_str()
    };
    let parsed = OpaqueJson::from_json_text(body)
        .and_then(|document| document.project::<BTreeMap<String, JsonProjection<String>>>());
    Ok(parsed
        .map(|entries| {
            entries
                .into_iter()
                .filter_map(|(name, value)| value.value.map(|value| (name, value)))
                .collect()
        })
        .unwrap_or_default())
}

/// Python dict assignment: an existing key keeps its position and takes the
/// new value; a new key is appended.
fn insert_header(headers: &mut Vec<(String, String)>, name: &str, value: String) {
    if let Some(existing) = headers.iter_mut().find(|(key, _)| key == name) {
        existing.1 = value;
    } else {
        headers.push((name.to_string(), value));
    }
}

/// Probe selected directories with bounded concurrency.
async fn list_tools<M: Mysql, U: AppUser + Sync + ?Sized>(
    mysql: &M,
    apps: &[&ConnectorApp],
    user: &U,
    grants: &Grants,
) -> MysqlResult<HashMap<String, Vec<ConnectorTool>>> {
    let batches = crate::apps_installed::directory::parallel(apps, |app| async move {
        let mut app_tools = Vec::new();
        if app.transport == "http" {
            // `_http_tools`: inline `httpTools` definitions, filtered by the
            // administrator allowlist, so the catalog matches the public MCP
            // entry for HTTP-transport apps.
            match super::http_tools::definitions(app) {
                Ok(definitions) => {
                    for tool in definitions {
                        if !app.allows_tool(&tool.name) {
                            continue;
                        }
                        app_tools.push(ConnectorTool {
                            name: wegent_protocol::connector::qualify_tool(&app.slug, &tool.name),
                            title: None,
                            description: tool.description,
                            raw_tool_name: tool.name,
                        });
                    }
                    return Some((app.slug.clone(), app_tools));
                }
                Err(error) => {
                    tracing::warn!(
                        connector = %app.slug,
                        %error,
                        "skipping invalid HTTP connector during tool discovery"
                    );
                }
            }
            return None;
        }
        let grant = grants.get(&app.slug);
        let row = grant.map(|g| &g.row);
        let CallSession {
            headers,
            attempted_access,
            ..
        } = match session_for_call(mysql, app, user).await {
            Ok(headers) => headers,
            // `_upstream_tools` wraps configuration failures in its 502
            // `HTTPException`, which `list_tools` skips.
            Err(error) => {
                super::refresh::record_session_error(mysql, row, &error).await;
                tracing::warn!(
                    connector = %app.slug,
                    %error,
                    "skipping unavailable connector during tool discovery"
                );
                return None;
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
            Err(error) => {
                tracing::warn!(connector=%app.slug,%error,"skipping unavailable connector");
                return None;
            }
        };
        for tool in upstream.iter() {
            if !app.allows_tool(&tool.name) {
                continue;
            }
            app_tools.push(ConnectorTool {
                name: wegent_protocol::connector::qualify_tool(&app.slug, &tool.name),
                title: tool.title.clone(),
                description: tool.description.clone().unwrap_or_default(),
                raw_tool_name: tool.name.clone(),
            });
        }
        Some((app.slug.clone(), app_tools))
    })
    .await;
    Ok(batches.into_iter().flatten().collect())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Inventory {
    Live,
    Cached,
    Compact,
}

/// Build the response for `installed_apps`.
pub(crate) async fn installed_apps<M, U>(
    mysql: &M,
    apps: &[ConnectorApp],
    user: &U,
    inventory: Inventory,
) -> MysqlResult<InstalledResponse>
where
    M: Mysql,
    U: AppUser + Sync + ?Sized,
{
    let visible = list_visible_apps(apps, user);
    let mut loaded = grants(mysql, visible.iter().copied(), user.user_id()).await?;
    let compact = inventory == Inventory::Compact;
    let probes: Vec<_> = visible
        .iter()
        .copied()
        .filter(|app| {
            if compact && app.tool_loading_mode == "lazy" {
                return false;
            }
            if !available(app, &loaded) {
                return false;
            }
            // Settings reads must observe upstream removals even within the cache TTL.
            inventory == Inventory::Live
                || app.transport == "http"
                || !loaded.get(&app.slug).is_some_and(|g| g.fresh_for(app))
        })
        .collect();
    let tools = list_tools(mysql, &probes, user, &loaded).await?;
    // A live probe can refresh or expire a grant. Reload only affected rows in one batch.
    let probed = probes
        .iter()
        .copied()
        .filter(|app| app.transport != "http" && app.auth_type != "none");
    for app in probed.clone() {
        loaded.remove(&app.slug);
    }
    loaded.extend(grants(mysql, probed, user.user_id()).await?);
    let tools_by_app: HashMap<String, Vec<ToolSummary>> = tools
        .into_iter()
        .map(|(slug, tools)| {
            let summaries = tools
                .into_iter()
                .map(|tool| ToolSummary {
                    name: tool.name,
                    title: tool.title,
                    description: tool.description,
                    raw_tool_name: Some(tool.raw_tool_name),
                    input_schema: None,
                    runtime_metadata: None,
                })
                .collect();
            (slug, summaries)
        })
        .collect();

    let mut items = Vec::with_capacity(visible.len());
    for app in visible {
        let stored = loaded.get(&app.slug).map(|g| &g.connection);
        let live_tools = tools_by_app.get(app.slug.as_str()).map(Vec::as_slice);
        if let Some(item) = installed_app_projection(app, stored, live_tools, compact) {
            items.push(item);
        }
    }
    Ok(InstalledResponse { apps: items })
}

/// Project one visible app into its installed entry, or `None` when the
/// caller has neither a `connected` nor an `expired` authorization.
///
/// Live discovery wins over the connection's cached tool summaries; the cache
/// keeps expired apps inspectable until the user re-authorizes.
fn installed_app_projection(
    app: &ConnectorApp,
    stored: Option<&ConnectorConnection>,
    live_tools: Option<&[ToolSummary]>,
    compact: bool,
) -> Option<InstalledApp> {
    let connection = if app.auth_type == "none" {
        connected_no_auth()
    } else {
        connection::response(stored)
    };
    let connected = connection.status == "connected";
    if !(connected || connection.status == "expired") {
        return None;
    }
    let mut app_tools = if stored.is_some_and(|grant| !connection::has_current_binding(grant)) {
        Vec::new()
    } else {
        live_tools.map(<[_]>::to_vec).unwrap_or_else(|| {
            stored
                .map(|stored| stored.tool_summaries.clone())
                .unwrap_or_default()
        })
    };
    app_tools.retain_mut(|tool| {
        let Some(raw_name) = tool
            .raw_tool_name
            .as_deref()
            .filter(|name| !name.is_empty())
        else {
            return false;
        };
        tool.name = wegent_protocol::connector::qualify_tool(&app.slug, raw_name);
        true
    });
    // Cached discovery predates administrator edits. It must not re-publish a
    // disabled operation when discovery fails or the grant needs renewal.
    if !app.tool_allowlist.is_empty() {
        app_tools.retain(|tool| {
            tool.raw_tool_name
                .as_ref()
                .is_some_and(|name| app.allows_tool(name))
        });
    }
    let deferred = compact && app.tool_loading_mode == "lazy";
    let callable = if deferred {
        app.auth_type == "none" || connection::is_usable(stored)
    } else {
        connected && !app_tools.is_empty()
    };
    if deferred {
        app_tools.clear();
    }
    Some(InstalledApp {
        id: app.slug.clone(),
        slug: app.slug.clone(),
        name: app.name.clone(),
        description: app.description.clone(),
        icon_url: app.icon_url.clone(),
        runtime_name: (callable || !app_tools.is_empty()).then(|| app.name.clone()),
        enabled: app.enabled,
        callable,
        connection,
        tool_loading_mode: app.tool_loading_mode.clone(),
        tool_summaries: app_tools,
    })
}

#[cfg(test)]
#[path = "service_tests.rs"]
mod tests;
