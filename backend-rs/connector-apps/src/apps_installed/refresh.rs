// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! OAuth grant refresh for an expired connector connection.
//!
//! Ports `ConnectorOAuthService.refresh_connection` together with the
//! `save_oauth_connection`, `clear_refresh_token`, and `set_status` writes it
//! performs, so `session_headers` renews an expired grant before tool
//! discovery exactly like the Python runtime does.
//!
//! Failure classes follow the source: a transport failure or a 5xx answer
//! keeps the refresh token for a later retry. Only an explicit invalid-grant
//! error clears it, and an unreadable credential is a
//! configuration fault rather than a rejected grant.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use brz_http::{Client as HttpClient, StatusCode, reqwest::Response};
use brz_mysql::{Mysql, MysqlError, MysqlTransaction};
use chrono::{Datelike, Duration as ChronoDuration, NaiveDateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use wegent_identity::flexible_auth::hex_sha256;

use super::connection::{self, ConnectorConnection, render_datetime};
use super::db::{self, KindRow};
use super::service::ConnectorApp;
use crate::sensitive_data::{CryptoError, decrypt_sensitive_data, encrypt_sensitive_data};

#[path = "refresh_diagnostics.rs"]
mod diagnostics;
use diagnostics::{TokenExchangeLog, TokenResponseMetadata};
#[path = "refresh_lease.rs"]
mod lease;

/// `DISCOVERY_TIMEOUT_SECONDS`: the source bounds the token exchange with it.
const REFRESH_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_TOKEN_RESPONSE_BYTES: usize = 64 * 1024;

/// `CONNECTOR_CONNECTION_NAMESPACE` used by `save_oauth_connection`.
const CONNECTION_NAMESPACE: &str = "system";

/// The app slug that refreshes through the first-party GitHub OAuth app.
const GITHUB_SLUG: &str = "github";

type RefreshKey = (i64, String);

/// Serialize token exchanges for the same grant within this backend process.
/// The database's conditional writes still guard against concurrent grant changes.
struct RefreshLock {
    key: RefreshKey,
    mutex: tokio::sync::Mutex<Option<PendingRefresh>>,
}

struct PendingRefresh {
    completed_at: Instant,
    refresh_token_encrypted: String,
}

fn refresh_locks() -> &'static Mutex<HashMap<RefreshKey, Weak<RefreshLock>>> {
    static LOCKS: OnceLock<Mutex<HashMap<RefreshKey, Weak<RefreshLock>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

impl RefreshLock {
    fn for_grant(user_id: i64, slug: &str) -> Arc<Self> {
        let key = (user_id, slug.to_string());
        let mut locks = refresh_locks().lock().unwrap();
        if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(Self {
            key: key.clone(),
            mutex: tokio::sync::Mutex::new(None),
        });
        locks.insert(key, Arc::downgrade(&lock));
        lock
    }
}

impl Drop for RefreshLock {
    fn drop(&mut self) {
        let mut locks = refresh_locks().lock().unwrap();
        // A new caller can replace the weak entry before this destructor runs.
        if locks
            .get(&self.key)
            .is_some_and(|lock| lock.strong_count() == 0)
        {
            locks.remove(&self.key);
        }
    }
}

/// One reason a stored grant could not be renewed.
#[derive(Debug)]
pub(crate) enum RefreshError {
    /// No stored connection, no readable refresh token, or no stored client
    /// registration to refresh against.
    Unavailable,
    /// `GIT_TOKEN_AES_KEY`/`GIT_TOKEN_AES_IV` cannot read the stored values.
    Crypto(CryptoError),
    /// A transport failure or a 5xx answer: the grant is kept for a retry.
    Provider(String),
    /// The provider could have consumed the old token before the failure.
    ProviderUncertain(String),
    /// The token endpoint rejected the grant: the refresh token is cleared.
    Rejected,
    Database(MysqlError),
}

impl RefreshError {
    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Self::Unavailable => "unavailable",
            Self::Crypto(_) => "crypto",
            Self::Provider(_) => "provider",
            Self::ProviderUncertain(_) => "provider_uncertain",
            Self::Rejected => "rejected",
            Self::Database(_) => "database",
        }
    }
}

impl std::fmt::Display for RefreshError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable => formatter.write_str("no renewable grant is stored"),
            Self::Crypto(error) => write!(formatter, "sensitive-data key unavailable: {error}"),
            Self::Provider(message) | Self::ProviderUncertain(message) => {
                write!(formatter, "token endpoint failed: {message}")
            }
            Self::Rejected => formatter.write_str("token endpoint rejected the refresh token"),
            Self::Database(error) => write!(formatter, "connection write failed: {error}"),
        }
    }
}

/// `GITHUB_TOKEN_URL`: the dedicated GitHub grant endpoint
/// (`ConnectorOAuthService.refresh_connection`).
pub(crate) const GITHUB_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";

/// `settings.GITHUB_OAUTH_CLIENT_ID`.
const GITHUB_CLIENT_ID_ENV: &str = "GITHUB_OAUTH_CLIENT_ID";
/// The first-party OAuth app key setting (`settings.GITHUB_OAUTH_CLIENT_*`).
const GITHUB_CLIENT_KEY_ENV: &str = "GITHUB_OAUTH_CLIENT_SECRET";
/// The token-request field carrying [`GITHUB_CLIENT_KEY_ENV`].
const GITHUB_CLIENT_KEY_FIELD: &str = "client_secret";
/// The dynamically registered client bound to a user grant.
#[derive(Debug, Deserialize)]
struct StoredClient {
    token_endpoint: String,
    client_id: String,
    #[serde(default)]
    resource: Option<String>,
}

/// `settings.GITHUB_OAUTH_CLIENT_ID` and `settings.GITHUB_OAUTH_CLIENT_KEY`.
///
/// GitHub is the one app authorized by a fixed first-party OAuth app instead of
/// dynamic client registration. Every other app refreshes through the
/// registration bound to the user grant.
pub(crate) struct OAuthConfig {
    pub(crate) github_client_id: String,
    pub(crate) github_client_key: String,
    pub(crate) github_token_endpoint: String,
}

impl OAuthConfig {
    /// Read the source-compatible environment.
    pub(crate) fn from_env() -> Self {
        let read = |name: &str| crate::config::env_or_dotenv(name).unwrap_or_default();
        Self {
            github_client_id: read(GITHUB_CLIENT_ID_ENV),
            github_client_key: read(GITHUB_CLIENT_KEY_ENV),
            github_token_endpoint: GITHUB_TOKEN_URL.to_string(),
        }
    }
}

/// The token request for one app: the dedicated GitHub app or the stored DCR
/// registration.
enum TokenRequest {
    Dynamic(StoredClient),
    GitHub {
        client_id: String,
        client_key: String,
    },
}

impl TokenRequest {
    fn endpoint<'a>(&'a self, config: &'a OAuthConfig) -> &'a str {
        match self {
            Self::Dynamic(client) => client.token_endpoint.as_str(),
            Self::GitHub { .. } => config.github_token_endpoint.as_str(),
        }
    }

    /// The refresh body, in the order the source sends it.
    fn form<'a>(&'a self, refresh_token: &'a str) -> Vec<(&'a str, &'a str)> {
        match self {
            Self::Dynamic(client) => refresh_form(client, refresh_token),
            Self::GitHub {
                client_id,
                client_key,
            } => vec![
                ("client_id", client_id.as_str()),
                (GITHUB_CLIENT_KEY_FIELD, client_key.as_str()),
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh_token),
            ],
        }
    }
}

/// The fields of one token response the source reads.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct TokenGrant {
    access_token: String,
    refresh_token: Option<String>,
    token_type: Option<String>,
    granted_scopes: Option<Vec<String>>,
    expires_at: Option<NaiveDateTime>,
}

/// Refresh the stored grant for `app` and `user_id`, returning the renewed
/// connection. Every write mirrors the source so the Python runtime and this
/// path stay interchangeable.
pub(crate) async fn refresh<M>(
    mysql: &M,
    app: &ConnectorApp,
    user_id: i64,
) -> Result<RefreshOutcome, RefreshError>
where
    M: Mysql,
{
    let config = OAuthConfig::from_env();
    refresh_with(mysql, app, user_id, &config).await
}

/// [`refresh`] with the OAuth application configuration supplied by the
/// caller, so tests exercise the real exchanges without touching the process
/// environment.
pub(crate) async fn refresh_with<M>(
    mysql: &M,
    app: &ConnectorApp,
    user_id: i64,
    config: &OAuthConfig,
) -> Result<RefreshOutcome, RefreshError>
where
    M: Mysql,
{
    let started_at = Instant::now();
    let lock = RefreshLock::for_grant(user_id, &app.slug);
    let mut pending = lock.mutex.lock().await;
    // A replica may still show the old token after a peer rotated or revoked it.
    // Check the writer before starting another exchange.
    let row = load_refresh_row_from_writer(mysql, app, user_id).await?;
    let previous = ConnectorConnection::from_row(&row);
    match connection::response(Some(&previous)).status.as_str() {
        "connected" => {
            return Ok(RefreshOutcome {
                connection: previous,
                disposition: RefreshDisposition::Reused,
            });
        }
        "expired" if connection::has_oauth_client(&previous) => {}
        _ => return Err(RefreshError::Unavailable),
    }
    // The stored ciphertext identifies the credential this attempt replaces.
    // Every write below is conditional on it, so a slower request cannot
    // overwrite a grant that another request (or a disconnect) already
    // committed.
    let expected = previous
        .refresh_token_encrypted
        .as_deref()
        .ok_or(RefreshError::Unavailable)?;
    // Only callers already queued during a wait share its result. Always
    // check the current grant first; a later caller can try again.
    if pending.as_ref().is_some_and(|wait| {
        started_at <= wait.completed_at && expected == wait.refresh_token_encrypted
    }) {
        return Err(lease::in_progress());
    }
    let refresh_token = previous
        .refresh_token()
        .ok_or(RefreshError::Crypto(CryptoError::Unreadable))?;
    let (request, registration) = token_request(mysql, app, &previous, config).await?;
    let owner = if app.slug == GITHUB_SLUG {
        None
    } else {
        match lease::claim(mysql, row.kinds_id, expected)
            .await
            .map_err(RefreshError::Database)?
        {
            lease::Claim::Acquired(owner) => Some(owner),
            lease::Claim::Expired => return Err(RefreshError::Rejected),
            lease::Claim::Pending => {
                if let Some(outcome) = lease::wait_for_refresh(mysql, app, user_id).await? {
                    return Ok(outcome);
                }
                *pending = Some(PendingRefresh {
                    completed_at: Instant::now(),
                    refresh_token_encrypted: expected.to_owned(),
                });
                return Err(lease::in_progress());
            }
        }
    };
    let form = request.form(&refresh_token);
    // A rejected request and a rejected payload both mean the stored grant is
    // unusable, so both must clear it before reporting the rejection.
    let grant = match request_tokens(&app.slug, request.endpoint(config), &form).await {
        Ok(grant) => grant,
        Err(error) => {
            tracing::warn!(
                connector = %app.slug,
                request_id = crate::request_id().as_deref(),
                connection_id = row.kinds_id,
                oauth_registration_id = previous.oauth_registration_id,
                connection_updated_at = %row.kinds_updated_at,
                access_expires_at = ?previous.expires_at,
                credential_revision = %hex_sha256(expected.as_bytes()),
                failure = error.kind(),
                "connector refresh failed for stored grant"
            );
            let may_have_rotated = matches!(error, RefreshError::ProviderUncertain(_));
            let result = if matches!(error, RefreshError::Rejected) {
                reject_grant(mysql, &row, expected, app, user_id).await
            } else {
                Err(error)
            };
            if let Some(owner) = owner.filter(|_| !may_have_rotated) {
                lease::release(mysql, row.kinds_id, &owner)
                    .await
                    .map_err(RefreshError::Database)?;
            }
            return result;
        }
    };

    let document = connection_payload(&app.slug, &previous, &grant, &refresh_token)?;
    let rows_affected = write_json_if_grant(
        mysql,
        row.kinds_id,
        &document,
        expected,
        &previous.access_token_encrypted,
        registration,
    )
    .await?;
    // If another attempt rotated or revoked this grant, its state is authoritative.
    // A failed app guard can also leave the consumed token and its lease in place.
    Ok(RefreshOutcome {
        connection: ConnectorConnection::from_row(
            &load_refresh_row_from_writer(mysql, app, user_id).await?,
        ),
        disposition: if rows_affected > 0 {
            RefreshDisposition::Persisted
        } else {
            RefreshDisposition::Superseded
        },
    })
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum RefreshDisposition {
    Persisted,
    Reused,
    Superseded,
}

#[derive(Debug)]
pub(crate) struct RefreshOutcome {
    pub(crate) connection: ConnectorConnection,
    pub(crate) disposition: RefreshDisposition,
}

impl RefreshOutcome {
    pub(crate) fn log(&self, connector: &str, trigger: &str, started: Instant) {
        let outcome = match self.disposition {
            RefreshDisposition::Persisted => "persisted",
            RefreshDisposition::Reused => "reused",
            RefreshDisposition::Superseded => "superseded",
        };
        tracing::info!(
            connector,
            request_id = crate::request_id().as_deref(),
            trigger,
            refresh_outcome = outcome,
            oauth_registration_id = self.connection.oauth_registration_id,
            expires_at = ?self.connection.expires_at,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "connector grant refresh completed"
        );
    }
}

/// Clear the stored grant, but only while it is still the one this attempt
/// used. A concurrent rotation wins and is reported instead.
async fn reject_grant<M>(
    mysql: &M,
    row: &KindRow,
    expected: &str,
    app: &ConnectorApp,
    user_id: i64,
) -> Result<RefreshOutcome, RefreshError>
where
    M: Mysql,
{
    let rows_affected = reject_if_grant(mysql, row.kinds_id, expected)
        .await
        .inspect_err(|error| {
            tracing::error!(
                connector = %app.slug,
                request_id = crate::request_id().as_deref(),
                failure = error.kind(),
                "could not clear rejected connector refresh token"
            );
        })?;
    tracing::info!(
        connector = %app.slug,
        request_id = crate::request_id().as_deref(),
        cleared = rows_affected > 0,
        "rejected connector refresh token cleanup completed"
    );
    if rows_affected == 0 {
        let current = ConnectorConnection::from_row(
            &load_refresh_row_from_writer(mysql, app, user_id).await?,
        );
        return if super::connection::is_usable(Some(&current)) {
            Ok(RefreshOutcome {
                connection: current,
                disposition: RefreshDisposition::Superseded,
            })
        } else {
            Err(RefreshError::Rejected)
        };
    }
    Err(RefreshError::Rejected)
}

/// `_stored_dynamic_client`: decrypt and decode the stored client.
fn stored_client(encrypted: &str) -> Result<StoredClient, RefreshError> {
    let plain = decrypt_sensitive_data(encrypted).map_err(RefreshError::Crypto)?;
    if plain == encrypted {
        // The ciphertext came back unchanged: the configured key is wrong.
        return Err(RefreshError::Crypto(CryptoError::Unreadable));
    }
    serde_json::from_str::<StoredClient>(&plain).map_err(|_| RefreshError::Unavailable)
}

/// `_require_github_config` and the source's branch on `connection.slug`:
/// GitHub refreshes through the first-party OAuth app, every other app through
/// its stored dynamic registration.
async fn token_request<M: Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    connection: &ConnectorConnection,
    config: &OAuthConfig,
) -> Result<(TokenRequest, Option<(i64, i64)>), RefreshError> {
    if app.slug == GITHUB_SLUG {
        return github_token_request(config).map(|request| (request, None));
    }
    let registration_id = connection
        .oauth_registration_id
        .ok_or(RefreshError::Unavailable)?;
    let registration = db::find_oauth_registration(mysql, registration_id, app.id, &app.slug)
        .await
        .map_err(RefreshError::Database)?
        .ok_or(RefreshError::Unavailable)?;
    let client = stored_client(&registration.client_encrypted)?;
    if client.resource.as_deref() != Some(app.mcp_url.as_str()) {
        return Err(RefreshError::Unavailable);
    }
    Ok((
        TokenRequest::Dynamic(client),
        Some((app.id, registration_id)),
    ))
}

fn github_token_request(config: &OAuthConfig) -> Result<TokenRequest, RefreshError> {
    if config.github_client_id.is_empty() || config.github_client_key.is_empty() {
        return Err(RefreshError::Unavailable);
    }
    Ok(TokenRequest::GitHub {
        client_id: config.github_client_id.clone(),
        client_key: config.github_client_key.clone(),
    })
}

/// The refresh request body, in the order the source sends it.
fn refresh_form<'a>(client: &'a StoredClient, refresh_token: &'a str) -> Vec<(&'a str, &'a str)> {
    let mut form = vec![
        ("client_id", client.client_id.as_str()),
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
    ];
    if let Some(resource) = client.resource.as_deref().filter(|value| !value.is_empty()) {
        form.push(("resource", resource));
    }
    form
}

/// POST the form to the token endpoint.
///
/// Configuration errors and malformed responses do not revoke a grant.
async fn request_tokens(
    connector: &str,
    endpoint: &str,
    form: &[(&str, &str)],
) -> Result<TokenGrant, RefreshError> {
    let exchange = TokenExchangeLog::new(connector, endpoint, form);
    let response = match send_token_request(endpoint, form, connector != GITHUB_SLUG).await {
        Ok(response) => response,
        Err(stage) => {
            exchange.failure(None, None, stage, None);
            return Err(if matches!(stage, "request_timeout" | "send_request") {
                RefreshError::ProviderUncertain(stage.into())
            } else {
                RefreshError::Provider(stage.into())
            });
        }
    };
    parse_token_response(response, &exchange).await
}

async fn parse_token_response(
    response: Response,
    exchange: &TokenExchangeLog<'_>,
) -> Result<TokenGrant, RefreshError> {
    let status = response.status();
    let metadata = TokenResponseMetadata::from_response(&response);
    let status_error = || RefreshError::Provider(format!("token endpoint answered {status}"));
    if !status.is_success() && !status.is_client_error() {
        exchange.failure(Some(&metadata), None, "http_status", None);
        return Err(if status.is_server_error() {
            RefreshError::ProviderUncertain(format!("token endpoint answered {status}"))
        } else {
            status_error()
        });
    }

    let body_result = if status == StatusCode::TOO_MANY_REQUESTS {
        // Look for rotation evidence without waiting on a stalled throttle response.
        match tokio::time::timeout(Duration::from_secs(1), read_token_response(response)).await {
            Ok(result) => result,
            Err(_) => Err("response_timeout"),
        }
    } else {
        read_token_response(response).await
    };
    let body = match body_result {
        Ok(body) => body,
        Err(stage) => {
            exchange.failure(Some(&metadata), None, stage, None);
            if status == StatusCode::TOO_MANY_REQUESTS && stage == "response_timeout" {
                return Err(RefreshError::ProviderUncertain(format!(
                    "token endpoint answered {status}"
                )));
            }
            // An incomplete body can hide a replacement refresh token even on a 4xx.
            return Err(if status.is_success() || stage != "decode_response" {
                RefreshError::ProviderUncertain(stage.into())
            } else {
                status_error()
            });
        }
    };
    let has_replacement = body
        .get("refresh_token")
        .is_some_and(|value| !value.is_null());
    if has_replacement
        && (!status.is_success() || body.get("error").is_some_and(|value| !value.is_null()))
    {
        exchange.failure(Some(&metadata), Some(&body), "invalid_grant_payload", None);
        return Err(RefreshError::ProviderUncertain(
            "OAuth response contains an error and a refresh token".into(),
        ));
    }
    if status != StatusCode::TOO_MANY_REQUESTS
        && let Some(code) = rejected_grant(&body)
    {
        exchange.failure(Some(&metadata), Some(&body), "rejected_grant", Some(code));
        return Err(RefreshError::Rejected);
    }
    if !status.is_success() {
        exchange.failure(Some(&metadata), Some(&body), "http_status", None);
        return Err(status_error());
    }
    parse_grant(&body).map_err(|error| {
        exchange.failure(Some(&metadata), Some(&body), "invalid_grant_payload", None);
        match error {
            RefreshError::Provider(message)
                if !body
                    .get("error")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.trim().is_empty()) =>
            {
                RefreshError::ProviderUncertain(message)
            }
            error => error,
        }
    })
}

/// Count decoded bytes, including chunked and transparently decompressed bodies.
/// The request deadline remains active until the body is fully read.
async fn read_token_response(mut response: Response) -> Result<Value, &'static str> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        if error.is_timeout() {
            "response_timeout"
        } else {
            "read_response"
        }
    })? {
        if chunk.len() > MAX_TOKEN_RESPONSE_BYTES - body.len() {
            return Err("response_too_large");
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| "decode_response")
}

async fn send_token_request(
    endpoint: &str,
    form: &[(&str, &str)],
    dynamic: bool,
) -> Result<Response, &'static str> {
    use brz_http::reqwest::redirect::Policy;

    let followed = Arc::new(AtomicBool::new(false));
    let policy = if dynamic {
        let followed = Arc::clone(&followed);
        Policy::custom(move |attempt| {
            let url = attempt.url();
            if matches!(
                attempt.status(),
                StatusCode::TEMPORARY_REDIRECT | StatusCode::PERMANENT_REDIRECT
            ) && attempt.previous().len() <= 3
                && attempt
                    .previous()
                    .first()
                    .is_some_and(|original| original.origin() == url.origin())
                && url.username().is_empty()
                && url.password().is_none()
            {
                followed.store(true, Ordering::Relaxed);
                attempt.follow()
            } else {
                attempt.stop()
            }
        })
    } else {
        Policy::none()
    };
    let client = HttpClient::builder()
        .connect_timeout(REFRESH_TIMEOUT)
        .read_timeout(REFRESH_TIMEOUT)
        .configure(|builder| builder.redirect(policy))
        .build()
        .map_err(|_| "build_client")?;
    // Breeze's slow request log includes the serialized request body.
    let request = client
        .as_reqwest()
        .post(endpoint)
        .header("accept", "application/json")
        .header("user-agent", super::SOURCE_USER_AGENT)
        .timeout(REFRESH_TIMEOUT)
        .form(form)
        .build()
        .map_err(|_| "build_request")?;
    client.as_reqwest().execute(request).await.map_err(|error| {
        // Only the initial connection can fail before any POST reaches the provider.
        if error.is_connect() && !followed.load(Ordering::Relaxed) {
            "connect"
        } else if error.is_timeout() {
            "request_timeout"
        } else {
            "send_request"
        }
    })
}

fn rejected_grant(payload: &Value) -> Option<&'static str> {
    match payload.get("error").and_then(Value::as_str) {
        Some("invalid_grant") => Some("invalid_grant"),
        Some("bad_refresh_token") => Some("bad_refresh_token"),
        _ => None,
    }
}

/// Read a grant without mistaking protocol/configuration faults for revocation.
fn parse_grant(payload: &Value) -> Result<TokenGrant, RefreshError> {
    if payload.get("error").is_some_and(|error| !error.is_null()) {
        return Err(RefreshError::Provider("OAuth token endpoint error".into()));
    }
    let access_token = payload
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if access_token.is_empty() {
        return Err(RefreshError::Provider(
            "OAuth access token is missing".into(),
        ));
    }
    let refresh_token = match payload.get("refresh_token") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if !value.is_empty() => Some(value.clone()),
        _ => {
            return Err(RefreshError::Provider(
                "OAuth refresh token is invalid".into(),
            ));
        }
    };
    let expires_at = match payload.get("expires_in") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_i64()
                .or_else(|| value.as_str().and_then(|value| value.trim().parse().ok()))
                .filter(|seconds| *seconds >= 0)
                .and_then(ChronoDuration::try_seconds)
                .and_then(|duration| Utc::now().naive_utc().checked_add_signed(duration))
                .filter(|date| date.year() <= 9999)
                .ok_or_else(|| RefreshError::Provider("OAuth token expiry is invalid".into()))?,
        ),
    };
    Ok(TokenGrant {
        access_token: access_token.to_string(),
        refresh_token,
        token_type: payload
            .get("token_type")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
        granted_scopes: payload
            .get("scope")
            .and_then(Value::as_str)
            .map(parse_scope),
        expires_at,
    })
}

/// `scope.replace(",", " ").split()` with empties dropped.
fn parse_scope(value: &str) -> Vec<String> {
    value
        .replace(',', " ")
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}

/// `save_oauth_connection`: the replacement `kinds.json` document.
fn connection_payload(
    slug: &str,
    previous: &ConnectorConnection,
    grant: &TokenGrant,
    previous_refresh_token: &str,
) -> Result<Value, RefreshError> {
    let mut scopes = grant
        .granted_scopes
        .clone()
        .unwrap_or_else(|| previous.granted_scopes.clone());
    scopes.sort();
    scopes.dedup();
    let expires_at = grant.expires_at.map(render_datetime);
    let refresh_token = grant
        .refresh_token
        .as_deref()
        .unwrap_or(previous_refresh_token);
    let mut document = json!({
        "apiVersion": "agent.wecode.io/v1",
        "kind": "ConnectorConnection",
        "metadata": {"name": slug, "namespace": CONNECTION_NAMESPACE},
        "spec": {
            "connectorAppSlug": slug,
            "status": "connected",
            "externalAccountName": previous.external_account_name,
            "grantedScopes": scopes,
            "expiresAt": expires_at,
            "accessTokenEncrypted": encrypt_sensitive_data(&grant.access_token)
                .map_err(RefreshError::Crypto)?,
            "refreshTokenEncrypted": encrypt_sensitive_data(refresh_token)
                .map_err(RefreshError::Crypto)?,
            "tokenType": grant.token_type.clone().unwrap_or_else(|| previous.token_type.clone()),
        }
    });
    if let Some(registration_id) = previous.oauth_registration_id {
        document["spec"]["oauthRegistrationId"] = json!(registration_id);
    }
    Ok(document)
}

/// `clear_refresh_token` followed by `set_status("expired")`, applied only
/// while `expected` is still the stored credential.
pub(crate) async fn reject_if_grant<M>(
    mysql: &M,
    id: i64,
    expected: &str,
) -> Result<u64, RefreshError>
where
    M: Mysql,
{
    let outcome = mysql
        .execute(
            "UPDATE kinds SET json = JSON_SET(json, \
             '$.spec.refreshTokenEncrypted', CAST('null' AS JSON), \
             '$.spec.status', 'expired'), \
             updated_at = NOW() \
             WHERE id = ? \
             AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.refreshTokenEncrypted')) = ?",
            (id, expected),
        )
        .await
        .map_err(RefreshError::Database)?;
    Ok(outcome.rows_affected)
}

/// Write a renewed grant only while it still belongs on this connection.
///
/// The write applies while `expected` is the stored refresh credential, or
/// while a competing refresh already committed its `invalid_grant` for that
/// same credential: the token endpoint rotates the refresh token on first use,
/// so the losing request is rejected and the delayed successful rotation must
/// still be able to restore the grant. That recovery is limited to an expired
/// connection that still carries the access token this attempt started from,
/// which keeps disconnects and re-authorizations authoritative.
pub(crate) async fn write_json_if_grant<M>(
    mysql: &M,
    id: i64,
    document: &Value,
    expected: &str,
    expected_access: &str,
    registration: Option<(i64, i64)>,
) -> Result<u64, RefreshError>
where
    M: Mysql,
{
    let payload = crate::json_compat::python_json_value(document);
    let (app_id, registration_id) = registration
        .map(|(app, id)| (Some(app), Some(id)))
        .unwrap_or_default();
    let outcome = mysql
        .execute(
            "UPDATE kinds AS grant_row
             LEFT JOIN kinds AS app ON app.id = ?
             LEFT JOIN kinds AS registration ON registration.id = ?
             SET grant_row.json = JSON_SET(CAST(? AS JSON),
                '$.spec.oauthDisconnectId', JSON_EXTRACT(grant_row.json, '$.spec.oauthDisconnectId'),
                '$.spec.toolSummaries', JSON_EXTRACT(grant_row.json, '$.spec.toolSummaries'),
                '$.spec.toolsDiscoveredAt', JSON_EXTRACT(grant_row.json, '$.spec.toolsDiscoveredAt')),
                grant_row.updated_at = NOW()
             WHERE grant_row.id = ? AND grant_row.is_active = 1
             AND (? IS NULL OR (
                 app.is_active = 1 AND registration.is_active = 1
                 AND JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.authType')) = 'oauth2'
                 AND JSON_TYPE(JSON_EXTRACT(registration.json, '$.spec.appId')) = 'INTEGER'
                 AND JSON_EXTRACT(registration.json, '$.spec.appId') = CAST(app.id AS JSON)
                 AND JSON_TYPE(JSON_EXTRACT(registration.json, '$.spec.epoch')) = 'STRING'
                 AND BINARY JSON_UNQUOTE(JSON_EXTRACT(registration.json, '$.spec.epoch')) =
                     COALESCE(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEpoch')), '')
             )) \
             AND ( \
               JSON_UNQUOTE(JSON_EXTRACT(grant_row.json, '$.spec.refreshTokenEncrypted')) = ? \
               OR ( \
                 COALESCE(JSON_UNQUOTE(JSON_EXTRACT(grant_row.json, '$.spec.refreshTokenEncrypted')), '') \
                   IN ('', 'null') \
                 AND JSON_UNQUOTE(JSON_EXTRACT(grant_row.json, '$.spec.status')) = 'expired' \
                 AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(grant_row.json, '$.spec.accessTokenEncrypted')), '') = ? \
               ) \
             )",
            (app_id, registration_id, payload.as_str(), id, app_id, expected, expected_access),
        )
        .await
        .map_err(RefreshError::Database)?;
    Ok(outcome.rows_affected)
}

/// The discovery outcome to persist on a stored connection.
///
/// A successful pass mirrors `ConnectorConnectionService.save_tool_summaries`
/// and replaces the cached surface; a failed pass keeps the cached surface and
/// records the error, and a rejected credential additionally flips the
/// connection to `expired` so the desktop offers re-authorization.
#[derive(Debug, Default)]
pub(crate) struct DiscoveryState<'a> {
    pub(crate) discovered_at: Option<&'a str>,
    pub(crate) tool_summaries: Option<&'a [Value]>,
    pub(crate) last_error: Option<&'a str>,
    pub(crate) expired: bool,
}

/// Persist the discovery outcome on a stored connection without touching the
/// stored grant.
///
/// The write patches only the discovery members on the row as it exists now.
/// Rewriting a document captured before the upstream call would put a
/// pre-refresh `accessTokenEncrypted`/`refreshTokenEncrypted`/`expiresAt` back,
/// undoing the grant rotation `session_headers` just performed.
pub(crate) async fn write_discovery_state<M>(
    mysql: &M,
    row: &KindRow,
    expected_access: &str,
    state: &DiscoveryState<'_>,
) -> Result<(), RefreshError>
where
    M: Mysql,
{
    match (state.discovered_at, state.tool_summaries, state.last_error) {
        (Some(discovered_at), Some(tool_summaries), None) => {
            let summaries =
                crate::json_compat::python_json_value(&Value::Array(tool_summaries.to_vec()));
            mysql
                .execute(
                    "UPDATE kinds SET json = JSON_SET(json, \
                     '$.spec.toolsDiscoveredAt', ?, \
                     '$.spec.toolSummaries', CAST(? AS JSON), \
                     '$.spec.lastError', CAST('null' AS JSON)), \
                     updated_at = NOW() WHERE id = ? AND is_active = 1 \
                     AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.accessTokenEncrypted')), '') = ?",
                    (discovered_at.to_string(), summaries.as_str(), row.kinds_id, expected_access),
                )
                .await
                .map(|_| ())
                .map_err(RefreshError::Database)
        }
        (None, None, Some(message)) => {
            let error = discovery_error(message);
            if state.expired {
                mysql
                    .execute(
                        "UPDATE kinds SET json = JSON_SET(json, \
                         '$.spec.lastError', CAST(? AS JSON), \
                         '$.spec.status', 'expired'), \
                         updated_at = NOW() WHERE id = ? AND is_active = 1 \
                         AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.accessTokenEncrypted')), '') = ?",
                        (error.as_str(), row.kinds_id, expected_access),
                    )
                    .await
                    .map(|_| ())
                    .map_err(RefreshError::Database)
            } else {
                mysql
                    .execute(
                        "UPDATE kinds SET json = JSON_SET(json, \
                         '$.spec.lastError', CAST(? AS JSON)), \
                         updated_at = NOW() WHERE id = ? AND is_active = 1 \
                         AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.accessTokenEncrypted')), '') = ?",
                        (error.as_str(), row.kinds_id, expected_access),
                    )
                    .await
                    .map(|_| ())
                    .map_err(RefreshError::Database)
            }
        }
        _ => Err(RefreshError::Unavailable),
    }
}

/// Expire only the credential an in-flight request actually used. A late 401
/// for an older access token must not invalidate a grant committed meanwhile.
pub(crate) async fn reject_credential_if_current<M>(
    mysql: &M,
    kind_id: i64,
    expected_access: &str,
    last_error: Option<&str>,
) -> Result<(), RefreshError>
where
    M: Mysql,
{
    if let Some(message) = last_error {
        let error = discovery_error(message);
        mysql
            .execute(
                "UPDATE kinds SET json = JSON_SET(json, '$.spec.status', 'expired', \
                 '$.spec.lastError', CAST(? AS JSON)), updated_at = NOW() WHERE id = ? \
                 AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.accessTokenEncrypted')), '') = ?",
                (error.as_str(), kind_id, expected_access),
            )
            .await
            .map(|_| ())
            .map_err(RefreshError::Database)
    } else {
        mysql
            .execute(
                "UPDATE kinds SET json = JSON_SET(json, '$.spec.status', 'expired'), \
                 updated_at = NOW() WHERE id = ? \
                 AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.accessTokenEncrypted')), '') = ?",
                (kind_id, expected_access),
            )
            .await
            .map(|_| ())
            .map_err(RefreshError::Database)
    }
}

/// Preserve discovery failures at every Rust directory entry point. Only an
/// upstream 401/403 expires the exact credential presented by this request;
/// transport and other status failures leave the grant retryable.
pub(crate) async fn record_directory_error<M>(
    mysql: &M,
    row: Option<&crate::apps_installed::db::KindRow>,
    attempted_access: Option<&str>,
    error: &super::mcp::McpError,
) where
    M: Mysql,
{
    let Some(row) = row else {
        return;
    };
    let result = match error {
        super::mcp::McpError::Unauthorized(message) => {
            let Some(attempted_access) = attempted_access else {
                return;
            };
            reject_credential_if_current(mysql, row.kinds_id, attempted_access, Some(message)).await
        }
        super::mcp::McpError::Transport(message) => {
            let Some(attempted_access) = attempted_access else {
                return;
            };
            write_discovery_state(
                mysql,
                row,
                attempted_access,
                &DiscoveryState {
                    last_error: Some(message),
                    ..Default::default()
                },
            )
            .await
        }
    };
    if let Err(error) = result {
        tracing::warn!(%error, "connector directory error could not be recorded");
    }
}

/// Configuration/provider failures occur before an upstream request. Record
/// them against the directory's original grant, never a subsequent account.
pub(crate) async fn record_session_error<M>(
    mysql: &M,
    row: Option<&KindRow>,
    error: &super::service::SessionError,
) where
    M: Mysql,
{
    if matches!(error, super::service::SessionError::AuthorizationRequired) {
        return;
    }
    let Some(row) = row else {
        return;
    };
    let connection = ConnectorConnection::from_row(row);
    record_directory_error(
        mysql,
        Some(row),
        Some(&connection.access_token_encrypted),
        &super::mcp::McpError::Transport(error.to_string()),
    )
    .await;
}

/// The `record_tool_error` payload (`{"message": ..., "at": ...}`).
fn discovery_error(message: &str) -> String {
    crate::json_compat::python_json_value(&json!({
        "message": message.chars().take(500).collect::<String>(),
        "at": Utc::now().to_rfc3339(),
    }))
}

async fn load_refresh_row<M: Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    user_id: i64,
) -> Result<KindRow, RefreshError> {
    // An issued rotation can be saved while the app is disabled, but a caller
    // must not receive that credential until the app is enabled again.
    let row = if app.slug == GITHUB_SLUG {
        db::find_connector_connection(mysql, &app.slug, user_id).await
    } else {
        db::find_bound_app_connection(mysql, &app.slug, user_id, Some((app.id, &app.mcp_url))).await
    };
    row.map_err(RefreshError::Database)?
        .ok_or(RefreshError::Unavailable)
}

/// Read the authoritative grant when a replica can still show an expired or
/// superseded credential.
pub(super) async fn load_refresh_row_from_writer<M: Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    user_id: i64,
) -> Result<KindRow, RefreshError> {
    let row: Option<KindRow> = mysql
        .with_transaction(async |tx| {
            if app.slug == GITHUB_SLUG {
                tx.fetch_optional(db::connector_connection_statement(&app.slug, user_id), ())
                    .await
            } else {
                tx.fetch_optional(
                    db::bound_app_connection_statement(),
                    (
                        app.slug.as_str(),
                        user_id,
                        Some(app.id),
                        Some(app.mcp_url.as_str()),
                    ),
                )
                .await
            }
        })
        .await
        .map_err(RefreshError::Database)?;
    row.ok_or(RefreshError::Unavailable)
}

#[cfg(test)]
#[path = "refresh_tests.rs"]
mod tests;
