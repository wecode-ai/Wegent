// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Browser OAuth sessions for the user-facing Connector Apps API.

use std::{sync::Arc, time::Duration};

use brz_http_server::{Context, ContextBinding, Html, HttpResponse, StatusCode};
use brz_mysql::RequestMysql;
use brz_redis::{Redis, RequestRedis, SetExpiration, SetOptions};
use serde::Serialize;
use serde_json::{Value, json};
use url::Url;

use crate::apps_installed::{
    connection::{self, ConnectorConnection},
    db::{self, UserRow},
    handler::{InstalledAppsCredentials, InstalledAppsUser},
    models::ConnectionResponse,
    service::{self, ConnectorApp},
};
use crate::{
    ConnectorState, config,
    http_compat::FastApiError,
    profiles::{self, OAuthClient},
};

mod configured;
pub(crate) mod grant;
mod page;
pub(crate) mod personal;
mod provider;
pub(crate) mod registration;
mod session;

use provider::Metadata;
use registration::{Profile, Registration};
use session::{Session, State};
use sha2::{Digest, Sha256};

const DEFAULT_CALLBACK: &str = "http://localhost:8000/api/connector-apps/oauth/callback";

struct Services<'a> {
    state: &'a ConnectorState,
    mysql: RequestMysql<'a>,
    redis: Option<RequestRedis<'a>>,
}

impl<'a> ContextBinding<'a, Arc<ConnectorState>> for Services<'a> {
    fn bind(state: &'a Arc<ConnectorState>, context: &'a Context) -> Self {
        Self {
            state,
            mysql: state.mysql.with_ctx(context),
            redis: state.redis.as_ref().map(|redis| redis.with_ctx(context)),
        }
    }
}

#[derive(Serialize)]
struct Created {
    session_id: String,
    poll_token: String,
    authorize_url: String,
    expires_at: i64,
    poll_interval_seconds: u8,
}

#[derive(Serialize)]
struct Polled {
    status: State,
    connection: Option<ConnectionResponse>,
    error: Option<String>,
}

pub(super) enum Outcome {
    Success,
    WeworkDesktopSuccess,
    Declined,
}

#[brz_http_server::post("/api/connector-apps/:slug/oauth/sessions")]
async fn create(
    #[inject(state)] services: Services<'_>,
    #[auth] principal: InstalledAppsUser,
    slug: String,
    body: &[u8],
) -> Result<Created, FastApiError> {
    let body = parse_session_body(body)?;
    let (ticket, desktop) = validate_body(body.as_ref())?;
    begin_session(&services, principal.into_row(), &slug, ticket, desktop).await
}

async fn begin_session(
    services: &Services<'_>,
    user: UserRow,
    slug: &str,
    ticket: Option<&str>,
    desktop: bool,
) -> Result<Created, FastApiError> {
    let app_row = db::find_connector_app_by_slug(&services.mysql, slug)
        .await
        .map_err(internal)?
        .ok_or_else(app_not_found)?;
    let app = service::row_to_app(&app_row);
    if app.slug != slug || !service::is_visible(&app, &user) {
        return Err(app_not_found());
    }
    ensure_oauth(&app)?;
    let user_id = user.users_id;
    if let Some(ticket) = ticket {
        session::authorize_ticket(&services.state.auth, ticket, &app, user_id)?;
    }
    let (disconnect_id, preferred) =
        grant::previous_grant(&services.mysql, &app_row, user_id, ticket.is_some()).await?;
    let client = OAuthClient::for_authorization(&app).await?;
    let configured = client.as_deref();
    let registered = if slug == "github" {
        None
    } else {
        let redirect = config::env_or_dotenv("CONNECTOR_OAUTH_REDIRECT_URI")
            .unwrap_or_else(|| DEFAULT_CALLBACK.to_owned());
        Some(if let Some(client) = configured {
            configured::bind(
                &services.mysql,
                &app_row,
                &app,
                client,
                &redirect,
                preferred,
            )
            .await?
        } else {
            let caller = personal::custom(&app.slug).then_some((services.state, user_id));
            let metadata = provider::discover(&app.mcp_url, caller).await?;
            let registration =
                dynamic_client(services, &app, &metadata, &redirect, preferred).await?;
            (metadata, registration)
        })
    };
    let now = session::now();
    let ttl = session::ttl()?;
    let expires_at = now
        .checked_add(ttl as i64)
        .ok_or_else(FastApiError::internal)?;
    let id = session::session_id()?;
    let poll_token = session::opaque_token::<32>()?;
    let nonce = session::opaque_token::<24>()?;
    let verifier = configured
        .is_none_or(|client| client.pkce)
        .then(session::opaque_token::<64>)
        .transpose()?;
    // Keep the configured client discriminator in the shared Redis format.
    let (app_epoch, configured_epoch) = if configured.is_some() {
        (None, Some(app.oauth_epoch))
    } else {
        (Some(app.oauth_epoch), None)
    };
    let mut session = Session {
        status: State::Pending,
        app_id: app.id,
        slug: app.slug,
        user_id,
        poll_token: poll_token.clone(),
        nonce,
        code_verifier: verifier,
        oauth: "github".to_owned(),
        wework_desktop: desktop,
        external: ticket.is_some(),
        oauth_disconnect_id: Some(disconnect_id),
        resource: Some(app.mcp_url),
        authorization_endpoint: None,
        token_endpoint: None,
        redirect_uri: None,
        client_id: None,
        oauth_registration_id: None,
        app_epoch,
        configured_epoch,
        expires_at,
        error: None,
        completed_at: None,
    };
    let state = session::sign(&services.state.auth, &id, &session, now)?;
    let authorize_url = if let Some((metadata, registration)) = registered {
        registered_authorization(&mut session, metadata, registration, configured, &state)?
    } else {
        let (github_id, _) = provider::github_config()?;
        let github_redirect = config::env_or_dotenv("GITHUB_OAUTH_REDIRECT_URI")
            .unwrap_or_else(|| DEFAULT_CALLBACK.to_owned());
        let github_scopes = config::env_or_dotenv("GITHUB_OAUTH_SCOPES")
            .unwrap_or_else(|| "repo read:org workflow".into());
        let challenge = session::pkce_challenge(
            session
                .code_verifier
                .as_deref()
                .ok_or_else(FastApiError::internal)?,
        );
        authorize_url(
            provider::GITHUB_AUTHORIZE,
            &[
                ("client_id", &github_id),
                ("redirect_uri", &github_redirect),
                ("scope", &github_scopes),
                ("state", &state),
                ("code_challenge", &challenge),
                ("code_challenge_method", "S256"),
            ],
        )?
    };
    session::write(services.redis.as_ref(), &id, &session, ttl, true).await?;
    Ok(Created {
        session_id: id,
        poll_token,
        authorize_url,
        expires_at,
        poll_interval_seconds: 2,
    })
}

fn registered_authorization(
    session: &mut Session,
    metadata: Metadata,
    registration: Registration,
    configured: Option<&OAuthClient>,
    state: &str,
) -> Result<String, FastApiError> {
    let client = registration.client;
    let mut params = vec![
        ("response_type", "code"),
        ("client_id", client.client_id.as_str()),
        ("redirect_uri", client.redirect_uri.as_str()),
    ];
    if let Some(config) = configured {
        if !config.scope.is_empty() {
            params.push(("scope", &config.scope));
        }
        params.extend(
            config
                .authorization_params
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        );
    } else {
        let scope = client
            .oauth_scope
            .as_deref()
            .filter(|value| !value.is_empty())
            .unwrap_or(&metadata.scope);
        params.extend([("scope", scope), ("resource", metadata.resource.as_str())]);
    }
    params.push(("state", state));
    let challenge = session
        .code_verifier
        .as_deref()
        .map(session::pkce_challenge);
    if let Some(challenge) = challenge.as_deref() {
        params.extend([
            ("code_challenge", challenge),
            ("code_challenge_method", "S256"),
        ]);
    }
    let url = authorize_url(&metadata.authorization_endpoint, &params)?;
    session.oauth = "dynamic".to_owned();
    session.oauth_registration_id = Some(registration.id);
    session.resource = Some(metadata.resource);
    session.authorization_endpoint = Some(metadata.authorization_endpoint);
    session.token_endpoint = Some(metadata.token_endpoint);
    session.redirect_uri = Some(client.redirect_uri);
    session.client_id = Some(client.client_id);
    Ok(url)
}

fn authorize_url(endpoint: &str, parameters: &[(&str, &str)]) -> Result<String, FastApiError> {
    let mut url = Url::parse(endpoint).map_err(internal)?;
    // Keep the first position and last value for duplicate query parameters.
    let mut positions = std::collections::BTreeMap::new();
    let mut pairs = Vec::with_capacity(parameters.len());
    for (key, value) in url.query_pairs().chain(
        parameters
            .iter()
            .map(|&(key, value)| (key.into(), value.into())),
    ) {
        let position = *positions.entry(key.clone()).or_insert(pairs.len());
        if position == pairs.len() {
            pairs.push((key, value));
        } else {
            pairs[position].1 = value;
        }
    }
    let encoded = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(&pairs)
        .finish()
        // urllib.parse.urlencode leaves RFC 3986 unreserved '~' intact.
        .replace("%7E", "~")
        .replace('*', "%2A");
    url.set_query((!encoded.is_empty()).then_some(&encoded));
    Ok(url.into())
}

fn ensure_oauth(app: &ConnectorApp) -> Result<(), FastApiError> {
    if app.auth_type != "oauth2" {
        return Err(detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Connector app does not use OAuth",
        ));
    }
    Ok(())
}

async fn dynamic_client(
    services: &Services<'_>,
    app: &ConnectorApp,
    metadata: &Metadata,
    redirect: &str,
    preferred: Option<i64>,
) -> Result<Registration, FastApiError> {
    let profile = Profile::current(&services.mysql, app.id, metadata).await?;
    if let Some(reg) = profile
        .lookup(&services.mysql, metadata, redirect, preferred)
        .await?
        && profile == Profile::current(&services.mysql, app.id, metadata).await?
    {
        return Ok(reg);
    }
    let progress = || {
        detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Connector OAuth client registration is in progress",
        )
    };
    let unavailable = || {
        detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Connector OAuth client registration is temporarily unavailable",
        )
    };
    let redis = services.redis.as_ref().ok_or_else(unavailable)?;
    let key = format!(
        "wegent:lock:connector-oauth-client:{}:{:x}",
        app.id,
        Sha256::digest(redirect)
    );
    const LEASE_SECONDS: u64 = 60;
    let options = SetOptions::default()
        .with_expiration(SetExpiration::Seconds(LEASE_SECONDS))
        .if_absent();
    let deadline = tokio::time::Instant::now() + provider::DISCOVERY_TIMEOUT;
    loop {
        if redis
            .set_with(&key, "1", options)
            .await
            .map_err(|_| unavailable())?
        {
            // Share the Source watchdog protocol with concurrent Python workers.
            // Keep polling the same registration future across lease renewals.
            let registration = register_under_lock(services, app, metadata, redirect);
            tokio::pin!(registration);
            let renewal = Duration::from_secs(LEASE_SECONDS / 2);
            let result = loop {
                match tokio::time::timeout(renewal, &mut registration).await {
                    Ok(result) => break result,
                    Err(_) => {
                        if !redis.expire(&key, LEASE_SECONDS).await.unwrap_or(false) {
                            return Err(progress());
                        }
                    }
                }
            };
            let _ = redis.del(&key).await;
            return result;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        let profile = Profile::current(&services.mysql, app.id, metadata).await?;
        if let Some(reg) = profile
            .lookup(&services.mysql, metadata, redirect, None)
            .await?
            && profile == Profile::current(&services.mysql, app.id, metadata).await?
        {
            return Ok(reg);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(progress());
        }
    }
}

async fn register_under_lock(
    services: &Services<'_>,
    app: &ConnectorApp,
    metadata: &Metadata,
    redirect: &str,
) -> Result<Registration, FastApiError> {
    let profile = Profile::current(&services.mysql, app.id, metadata).await?;
    if let Some(reg) = profile
        .lookup(&services.mysql, metadata, redirect, None)
        .await?
    {
        return Ok(reg);
    }
    let client = provider::register(
        metadata,
        profile.scope.as_deref(),
        redirect,
        personal::custom(&app.slug),
    )
    .await?;
    profile.publish(&services.mysql, metadata, client).await
}

#[brz_http_server::get("/api/connector-apps/oauth/sessions/:session_id/poll")]
async fn poll(
    #[inject(state)] services: Services<'_>,
    #[auth] principal: InstalledAppsUser,
    session_id: String,
    poll_token: Option<String>,
) -> Result<Polled, FastApiError> {
    let token = poll_token.ok_or_else(|| missing_query("poll_token"))?;
    let session = session::read(services.redis.as_ref(), &session_id).await?;
    let user = principal.into_row();
    if !session::equal_secret(&session.poll_token, &token) || session.user_id != user.users_id {
        return Err(detail(
            StatusCode::UNAUTHORIZED,
            "Invalid connector authorization polling token",
        ));
    }
    let mut result = Polled {
        status: session.status,
        connection: None,
        error: None,
    };
    match session.status {
        State::Pending | State::Declined => {}
        State::Failed => {
            result.error = Some(
                session
                    .error
                    .filter(|error| !error.is_empty())
                    .unwrap_or_else(|| "Connector authorization failed".into()),
            );
        }
        State::Success => {
            let row = if session.is_dynamic() {
                let app = db::find_connector_app_by_slug(&services.mysql, &session.slug)
                    .await
                    .map_err(internal)?;
                if let Some(row) = app.filter(|row| row.kinds_id == session.app_id) {
                    let app = service::row_to_app(&row);
                    db::find_bound_app_connection(
                        &services.mysql,
                        &session.slug,
                        user.users_id,
                        Some((app.id, &app.mcp_url)),
                    )
                    .await
                    .map_err(internal)?
                } else {
                    None
                }
            } else {
                db::find_connector_connection(&services.mysql, &session.slug, user.users_id)
                    .await
                    .map_err(internal)?
            };
            let stored = row.as_ref().map(ConnectorConnection::from_row);
            result.connection = Some(connection::response(stored.as_ref()));
        }
    }
    Ok(result)
}

#[brz_http_server::get("/api/connector-apps/oauth/callback", access = public)]
async fn callback(
    #[inject(state)] services: Services<'_>,
    #[header("accept-language")] accept_language: Option<&str>,
    state: Option<String>,
    code: Option<String>,
    error: Option<String>,
) -> Result<HttpResponse<Html>, FastApiError> {
    let token = state.ok_or_else(|| missing_query("state"))?;
    let outcome = complete(&services, &token, code.as_deref(), error.as_deref()).await?;
    page::render(outcome, accept_language.unwrap_or_default())
}

#[brz_http_server::delete("/api/connector-apps/:slug/connection")]
async fn disconnect(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] principal: InstalledAppsCredentials,
    slug: String,
) -> Result<brz_http_server::Response, FastApiError> {
    grant::disconnect(&mysql, &slug, &principal.0).await?;
    Ok(brz_http_server::Response::empty(StatusCode::NO_CONTENT))
}

async fn complete(
    services: &Services<'_>,
    token: &str,
    code: Option<&str>,
    error: Option<&str>,
) -> Result<Outcome, FastApiError> {
    let claims = session::verify(&services.state.auth, token)?;
    let id = &claims.session_id;
    let mut session = session::read(services.redis.as_ref(), id).await?;
    session::correlate(&claims, &session)?;
    if session.status != State::Pending {
        return Err(detail(
            StatusCode::CONFLICT,
            "Connector authorization session has already completed",
        ));
    }
    let code = code.filter(|value| !value.is_empty());
    let provider_error = error.filter(|value| !value.is_empty());
    if code.is_none() && provider_error.is_none() {
        return Err(detail(
            StatusCode::BAD_REQUEST,
            "GitHub authorization code is missing",
        ));
    }
    let redis = services.redis.as_ref().ok_or_else(FastApiError::internal)?;
    session::claim_callback(redis, id, &session).await?;
    if let Some(provider_error) = provider_error {
        session.status = State::Declined;
        session.error = Some(provider_error.to_owned());
        session::write(Some(redis), id, &session, session.remaining(), false).await?;
        return Ok(Outcome::Declined);
    }

    let configured = match configured::for_callback(&services.mysql, &session).await {
        Ok(client) => client,
        Err(error) => {
            save_failure(services, id, session, "Connector app is unavailable").await?;
            if error.status() == StatusCode::NOT_FOUND {
                return Err(error);
            }
            return Err(detail(
                StatusCode::CONFLICT,
                "Connector authorization must be restarted",
            ));
        }
    };
    let code = code.expect("a code is required without a provider error");
    let exchange = provider::exchange(&session, code, configured.as_deref()).await;
    drop(configured);
    let Ok((tokens, login)) = exchange else {
        let message = "Connector authorization could not be completed";
        save_failure(services, id, session, message).await?;
        return Err(detail(StatusCode::BAD_GATEWAY, message));
    };

    match grant::write(&services.mysql, &session, &tokens, login.as_deref()).await? {
        grant::WriteResult::Saved(grant_id) => {
            grant::reload_saved_grant(&services.mysql, grant_id).await?;
            if session.is_dynamic() {
                cache_authorized_tools(services, &session).await;
            }
        }
        grant::WriteResult::AlreadyAuthorized => {}
        grant::WriteResult::Disconnected => {
            let message = "Connector was disconnected during authorization";
            save_failure(services, id, session, message).await?;
            return Err(detail(StatusCode::CONFLICT, message));
        }
        grant::WriteResult::AppUnavailable(error) => {
            save_failure(services, id, session, "Connector app is unavailable").await?;
            return Err(error);
        }
    }

    session.status = State::Success;
    session.completed_at = Some(session::now());
    session.code_verifier = None;
    session::write(Some(redis), id, &session, session.remaining(), false).await?;
    Ok(if session.wework_desktop {
        Outcome::WeworkDesktopSuccess
    } else {
        Outcome::Success
    })
}

async fn cache_authorized_tools(services: &Services<'_>, session: &Session) {
    let result = async {
        let app = db::find_connector_app_by_slug(&services.mysql, &session.slug)
            .await
            .map_err(internal)?
            .map(|row| service::row_to_app(&row));
        let user = db::find_user_by_id(&services.mysql, session.user_id)
            .await
            .map_err(internal)?;
        if let Some((app, user)) = app.zip(user) {
            if app.tool_loading_mode == "lazy" {
                return Ok(());
            }
            let (summaries, expected_access) =
                crate::apps_installed::refresh_endpoint::discover_authorized_tools(
                    &services.mysql,
                    &app,
                    &user,
                )
                .await
                .map_err(|_| FastApiError::internal())?;
            grant::save_tool_summaries(
                &services.mysql,
                &app.slug,
                user.users_id,
                &expected_access,
                summaries,
            )
            .await?;
        }
        Ok::<_, FastApiError>(())
    }
    .await;
    if result.is_err() {
        tracing::warn!("failed to cache tools after connector authorization");
    }
}

async fn save_failure(
    services: &Services<'_>,
    id: &str,
    mut session: Session,
    message: &str,
) -> Result<(), FastApiError> {
    session.status = State::Failed;
    session.error = Some(message.to_owned());
    session::write(
        services.redis.as_ref(),
        id,
        &session,
        session.remaining(),
        false,
    )
    .await
}

// FastAPI treats an absent body as None even with Content-Type: application/json.
fn parse_session_body(bytes: &[u8]) -> Result<Option<Value>, FastApiError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    serde_json::from_slice(bytes).map_err(|err| {
        let line_start = bytes.iter().enumerate().filter(|(_,b)|**b == b'\n')
            .take(err.line().saturating_sub(1)).last().map_or(0,|(pos,_)|pos+1);
        let offset = if err.is_eof() { bytes.len() } else {line_start + err.column().saturating_sub(1)};
        FastApiError::request_validation([json!({
            "type":"json_invalid", "loc":["body",String::from_utf8_lossy(&bytes[..offset.min(bytes.len())]).chars().count()],
            "msg":"JSON decode error", "input":{}, "ctx":{"error":err.to_string()}
        })])
    })
}

fn validate_body(body: Option<&Value>) -> Result<(Option<&str>, bool), FastApiError> {
    let Some(body) = body.filter(|body| !body.is_null()) else {
        return Ok((None, false));
    };
    let Some(fields) = body.as_object() else {
        return Err(FastApiError::request_validation([json!({
            "type": "model_attributes_type", "loc": ["body"],
            "msg": "Input should be a valid dictionary or object to extract fields from", "input": body,
        })]));
    };
    let ticket = fields
        .get("authorization_ticket")
        .filter(|value| !value.is_null());
    let source = fields.get("source").filter(|value| !value.is_null());
    let mut errors = Vec::new();
    if let Some(ticket) = ticket {
        match ticket.as_str().map(|text| text.chars().count()) {
            None => errors.push(json!({
                "type":"string_type","loc":["body","authorization_ticket"],
                "msg":"Input should be a valid string","input":ticket,
            })),
            Some(0) => errors.push(json!({
                "type":"string_too_short","loc":["body","authorization_ticket"],
                "msg":"String should have at least 1 character","input":ticket,"ctx":{"min_length":1},
            })),
            Some(length) if length > 2048 => errors.push(json!({
                "type":"string_too_long","loc":["body","authorization_ticket"],
                "msg":"String should have at most 2048 characters","input":ticket,"ctx":{"max_length":2048},
            })),
            Some(_) => {}
        }
    }
    if let Some(source) = source
        && source.as_str() != Some("wework_desktop")
    {
        errors.push(json!({"type":"literal_error","loc":["body","source"],
            "msg":"Input should be 'wework_desktop'","input":source,"ctx":{"expected":"'wework_desktop'"}}));
    }
    if !errors.is_empty() {
        return Err(FastApiError::request_validation(errors));
    }
    Ok((ticket.and_then(Value::as_str), source.is_some()))
}

fn missing_query(field: &str) -> FastApiError {
    FastApiError::request_validation([
        json!({"type":"missing","loc":["query",field],"msg":"Field required","input":null}),
    ])
}

fn app_not_found() -> FastApiError {
    FastApiError::not_found("Connector app not found")
}

fn detail(status: StatusCode, message: impl Into<String>) -> FastApiError {
    FastApiError::detail(status, message)
}

fn internal(_error: impl std::fmt::Display) -> FastApiError {
    // Redis/MySQL/HTTP failures may include authentication material.
    tracing::warn!("connector authorization operation failed");
    FastApiError::internal()
}

fn env(key: &str) -> String {
    config::env_or_dotenv(key).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authorize_url_overwrites_parameters_preserving_query_order() {
        assert_eq!(
            authorize_url(
                "https://example.test/authorize?existing=1&state=old&existing=2#fragment",
                &[("state", "new ~*"), ("response_type", "code")]
            )
            .unwrap(),
            "https://example.test/authorize?existing=2&state=new+~%2A&response_type=code#fragment"
        );
    }

    #[test]
    fn empty_session_request_is_absent_but_invalid_json_is_rejected() {
        for raw in [b"".as_slice(), b"null"] {
            assert!(parse_session_body(raw).unwrap().is_none());
        }
        assert_eq!(parse_session_body(b"{}").unwrap(), Some(json!({})));
        for raw in [b" ".as_slice(), b"{"] {
            assert_eq!(
                parse_session_body(raw).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
    }

    #[test]
    fn session_creation_body_preserves_optional_and_validation_semantics() {
        assert_eq!(validate_body(None).unwrap(), (None, false));
        let body = json!({"authorization_ticket":"ticket","source":"wework_desktop"});
        assert_eq!(validate_body(Some(&body)).unwrap(), (Some("ticket"), true));
        assert_eq!(
            validate_body(Some(&json!({"authorization_ticket":"","source":"other"})))
                .unwrap_err()
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}
