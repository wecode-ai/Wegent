// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! OAuth metadata discovery, registration, and provider calls.

use std::time::Duration;

use brz_http::reqwest::redirect;
use brz_http::{Client, RequestBuilder, Response};
use brz_http_server::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use super::{FastApiError, config, detail, env, session::Session};
use crate::apps_installed::SOURCE_USER_AGENT;

pub(super) const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_PROVIDER_BODY: usize = 1024 * 1024;
pub(super) const GITHUB_AUTHORIZE: &str = "https://github.com/login/oauth/authorize";
pub(super) const GITHUB_TOKEN: &str = "https://github.com/login/oauth/access_token";
const GITHUB_USER: &str = "https://api.github.com/user";
const GITHUB_REVOKE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
pub(super) struct Metadata {
    pub resource: String,
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub registration_endpoint: Option<String>,
    pub scope: String,
}

/// The encrypted, non-secret client binding shared by both registration modes.
#[derive(Deserialize, Serialize)]
pub(super) struct RegisteredClient {
    pub issuer: String,
    pub resource: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub registration_endpoint: Option<String>,
    pub redirect_uri: String,
    pub client_id: String,
    pub oauth_scope: Option<String>,
}

impl Metadata {
    pub(super) fn registration(
        &self,
        client_id: &str,
        redirect_uri: &str,
        scope: Option<&str>,
    ) -> RegisteredClient {
        RegisteredClient {
            issuer: self.issuer.clone(),
            resource: self.resource.clone(),
            authorization_endpoint: self.authorization_endpoint.clone(),
            token_endpoint: self.token_endpoint.clone(),
            registration_endpoint: self.registration_endpoint.clone(),
            redirect_uri: redirect_uri.to_owned(),
            client_id: client_id.to_owned(),
            oauth_scope: scope.map(str::to_owned),
        }
    }
}

#[derive(Deserialize)]
pub(super) struct TokenGrant {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub token_type: Option<String>,
    pub scope: Option<String>,
    #[serde(default, deserialize_with = "expires_in")]
    pub expires_in: Option<i64>,
}

fn expires_in<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    match value {
        None => Ok(None),
        Some(Value::String(value)) if value.is_empty() => Ok(None),
        Some(Value::String(value)) => value.parse().map(Some).map_err(serde::de::Error::custom),
        Some(Value::Number(value)) => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| serde::de::Error::custom("invalid expires_in")),
        Some(_) => Err(serde::de::Error::custom("invalid expires_in")),
    }
}

fn secure(url: &Url) -> bool {
    let host = url.host_str();
    host.is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && (url.scheme() == "https"
            || url.scheme() == "http" && matches!(host, Some("localhost" | "127.0.0.1" | "[::1]")))
}

fn parse_secure_url(raw: &str, field: &str) -> Result<Url, FastApiError> {
    Url::parse(raw.trim()).ok().filter(secure).ok_or_else(|| {
        detail(
            StatusCode::BAD_REQUEST,
            format!("Connector OAuth {field} must use https"),
        )
    })
}

pub(super) fn secure_url(raw: &str, field: &str) -> Result<String, FastApiError> {
    parse_secure_url(raw, field)?;
    Ok(raw.trim().to_owned())
}

fn client(follow: bool) -> Result<Client, FastApiError> {
    let policy = if follow {
        redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 20 || !secure(attempt.url()) {
                return attempt.error("invalid OAuth discovery redirect");
            }
            attempt.follow()
        })
    } else {
        // A grant request must never send a code or client secret to a redirect target.
        redirect::Policy::none()
    };
    Client::builder()
        .connect_timeout(DISCOVERY_TIMEOUT)
        .read_timeout(DISCOVERY_TIMEOUT)
        .configure(|builder| builder.no_proxy().redirect(policy))
        .build()
        .map_err(|_| discovery_failure())
}

fn discovery_failure() -> FastApiError {
    detail(StatusCode::BAD_GATEWAY, "Connector OAuth discovery failed")
}

async fn send(request: RequestBuilder) -> Result<Response, ()> {
    request
        .header("user-agent", SOURCE_USER_AGENT)
        .timeout(DISCOVERY_TIMEOUT)
        .send_without_slow_log()
        .await
        .map_err(|_| ())
}

async fn bounded_json(mut response: Response) -> Result<Value, ()> {
    if !response.status().is_success() {
        return Err(());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
        if bytes.len().saturating_add(chunk.len()) > MAX_PROVIDER_BODY {
            return Err(());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| ())
}

async fn metadata_at(
    client: &Client,
    custom: bool,
    urls: Vec<String>,
) -> Result<Value, FastApiError> {
    let mut error = discovery_failure();
    for url in urls {
        let pinned = if custom {
            Some(
                super::personal::client(&url)
                    .await
                    .map_err(|_| discovery_failure())?,
            )
        } else {
            None
        };
        if let Ok(request) = pinned.as_ref().unwrap_or(client).get(url)
            && let Ok(response) = send(request.header("accept", "*/*")).await
            && let Ok(payload) = bounded_json(response).await
        {
            if payload.is_object() {
                return Ok(payload);
            }
            error = detail(
                StatusCode::BAD_GATEWAY,
                "Connector OAuth discovery returned no metadata",
            );
        } else {
            error = discovery_failure();
        }
    }
    Err(error)
}

fn resource_metadata_urls(resource: &str, header: &str) -> Result<Vec<String>, FastApiError> {
    if let Some((_, suffix)) = header.split_once("resource_metadata=\"")
        && let Some((location, _)) = suffix.split_once('"')
        && !location.is_empty()
    {
        return Ok(vec![secure_url(location, "resource metadata URL")?]);
    }
    let url = Url::parse(resource).map_err(|_| discovery_failure())?;
    let root = format!(
        "{}/.well-known/oauth-protected-resource",
        url.origin().ascii_serialization()
    );
    let path = raw_path(resource);
    Ok(if path.is_empty() {
        vec![root]
    } else {
        vec![format!("{root}{path}"), root]
    })
}

fn raw_path(url: &str) -> &str {
    let after_scheme = url.split_once("://").map_or("", |(_, rest)| rest);
    let without_query = after_scheme.split(['?', '#']).next().unwrap_or_default();
    without_query
        .find('/')
        .map_or("", |index| &without_query[index..])
}

fn issuer_metadata_urls(issuer: &str) -> Result<Vec<String>, FastApiError> {
    let url = Url::parse(issuer).map_err(|_| discovery_failure())?;
    let origin = url.origin().ascii_serialization();
    let path = raw_path(issuer).trim_end_matches('/');
    let mut urls = vec![
        format!("{origin}/.well-known/oauth-authorization-server{path}"),
        format!("{origin}/.well-known/openid-configuration{path}"),
    ];
    if !path.is_empty() {
        urls.push(format!("{origin}{path}/.well-known/openid-configuration"));
    }
    Ok(urls)
}

/// Registration and session creation share the same personal discovery budget.
pub(super) async fn discover(
    resource: &str,
    personal: Option<(&crate::ConnectorState, i64)>,
) -> Result<Metadata, FastApiError> {
    let url = parse_secure_url(resource, "resource URL")?;
    let fetch = fetch_metadata(resource.trim().to_owned(), personal.is_some());
    let Some((state, user)) = personal else {
        return fetch.await;
    };
    let origin = url.origin().ascii_serialization();
    crate::apps_installed::coordination::scope(
        state,
        crate::apps_installed::admission::with_capacity(&origin, user, true, async {
            tokio::time::timeout(Duration::from_secs(30), fetch)
                .await
                .map_err(|_| detail(StatusCode::GATEWAY_TIMEOUT, "MCP discovery timed out"))?
        }),
    )
    .await
    .map_err(|_| detail(StatusCode::SERVICE_UNAVAILABLE, "MCP discovery busy"))?
}

async fn fetch_metadata(resource: String, custom: bool) -> Result<Metadata, FastApiError> {
    let client = if custom {
        super::personal::client(&resource)
            .await
            .map_err(|_| discovery_failure())?
    } else {
        client(true)?
    };
    let response = send(
        client
            .get(&resource)
            .map_err(|_| discovery_failure())?
            .header("accept", "application/json, text/event-stream"),
    )
    .await
    .map_err(|_| discovery_failure())?;
    let header = response
        .headers()
        .get("www-authenticate")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let resource_metadata =
        metadata_at(&client, custom, resource_metadata_urls(&resource, header)?).await?;
    if resource_metadata["resource"].as_str() != Some(&resource) {
        return Err(detail(
            StatusCode::BAD_GATEWAY,
            "Connector OAuth resource metadata does not match the resource",
        ));
    }
    let issuer = resource_metadata["authorization_servers"]
        .as_array()
        .and_then(|servers| servers.first())
        .ok_or_else(|| {
            detail(
                StatusCode::BAD_GATEWAY,
                "Connector OAuth resource metadata has no authorization server",
            )
        })?;
    let issuer = secure_url(issuer.as_str().unwrap_or_default(), "authorization server")?;
    let metadata = metadata_at(&client, custom, issuer_metadata_urls(&issuer)?).await?;
    if metadata["issuer"].as_str() != Some(&issuer) {
        return Err(detail(
            StatusCode::BAD_GATEWAY,
            "Connector OAuth metadata does not match the issuer",
        ));
    }
    let endpoint =
        |key: &str, label: &str| secure_url(metadata[key].as_str().unwrap_or_default(), label);
    if custom {
        for field in [
            "authorization_endpoint",
            "token_endpoint",
            "registration_endpoint",
        ] {
            if field == "registration_endpoint"
                && metadata[field].as_str().is_none_or(str::is_empty)
            {
                continue;
            }
            super::personal::client(&endpoint(field, field)?)
                .await
                .map_err(|_| discovery_failure())?;
        }
    }
    Ok(Metadata {
        resource,
        issuer,
        authorization_endpoint: endpoint("authorization_endpoint", "authorization endpoint")?,
        token_endpoint: endpoint("token_endpoint", "token endpoint")?,
        registration_endpoint: metadata["registration_endpoint"]
            .as_str()
            .filter(|url| !url.is_empty())
            .map(|url| secure_url(url, "registration endpoint"))
            .transpose()?,
        scope: metadata["scopes_supported"]
            .as_array()
            .map(|scopes| {
                scopes
                    .iter()
                    .map(|scope| {
                        scope
                            .as_str()
                            .map_or_else(|| scope.to_string(), str::to_owned)
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default(),
    })
}

pub(super) async fn register(
    metadata: &Metadata,
    scope: Option<&str>,
    redirect_uri: &str,
    custom: bool,
) -> Result<RegisteredClient, FastApiError> {
    let endpoint = metadata.registration_endpoint.as_deref().ok_or_else(|| {
        detail(
            StatusCode::BAD_GATEWAY,
            "Connector OAuth server does not support client registration",
        )
    })?;
    let mut body = json!({
        "client_name": "Wegent",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    });
    if let Some(scope) = scope.filter(|value| !value.is_empty()) {
        body["scope"] = json!(scope);
    }
    let registration_failure = || {
        detail(
            StatusCode::BAD_GATEWAY,
            "Connector OAuth client registration failed",
        )
    };
    let response = send(
        (if custom {
            super::personal::client(endpoint)
                .await
                .map_err(|_| registration_failure())?
        } else {
            client(false)?
        })
        .post(endpoint)
        .map_err(|_| registration_failure())?
        .header("accept", "*/*")
        .json(&body),
    )
    .await
    .map_err(|_| registration_failure())?;
    let payload = bounded_json(response)
        .await
        .map_err(|_| registration_failure())?;
    let client_id = payload["client_id"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(registration_failure)?;
    Ok(metadata.registration(client_id, redirect_uri, scope))
}

pub(super) fn github_config() -> Result<(String, String), FastApiError> {
    let id = env("GITHUB_OAUTH_CLIENT_ID");
    let secret = env("GITHUB_OAUTH_CLIENT_SECRET");
    if id.is_empty() || secret.is_empty() {
        return Err(detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "GitHub OAuth is not configured",
        ));
    }
    Ok((id, secret))
}

pub(super) async fn revoke_github_token(token: &str) {
    let id = env("GITHUB_OAUTH_CLIENT_ID");
    if id.is_empty() || token.is_empty() {
        return;
    }
    let secret = env("GITHUB_OAUTH_CLIENT_SECRET");
    let endpoint = format!("https://api.github.com/applications/{id}/token");
    if let Ok(client) = client(false)
        && let Ok(request) = client.delete(endpoint)
    {
        let _ = request
            .header("accept", "application/vnd.github+json")
            .header("user-agent", SOURCE_USER_AGENT)
            .basic_auth(id, Some(secret))
            .json(&json!({ "access_token": token }))
            .timeout(GITHUB_REVOKE_TIMEOUT)
            .send_without_slow_log()
            .await;
    }
}

pub(super) async fn exchange(
    session: &Session,
    code: &str,
    configured: Option<&super::OAuthClient>,
) -> Result<(TokenGrant, Option<String>), ()> {
    let http = if super::personal::custom(&session.slug) {
        super::personal::client(session.token_endpoint.as_deref().ok_or(())?).await?
    } else {
        client(false).map_err(|_| ())?
    };
    let verifier = || session.code_verifier.as_deref().ok_or(());
    let request = if let Some(config) = configured {
        config.authorization_code(&http, session, code)?
    } else if session.is_dynamic() {
        let endpoint = session.token_endpoint.as_deref().ok_or(())?;
        secure_url(endpoint, "token endpoint").map_err(|_| ())?;
        http.post(endpoint)
            .map_err(|_| ())?
            .header("accept", "*/*")
            .form(&[
                ("grant_type", "authorization_code"),
                ("client_id", session.client_id.as_deref().ok_or(())?),
                ("code", code),
                ("redirect_uri", session.redirect_uri.as_deref().ok_or(())?),
                ("code_verifier", verifier()?),
                ("resource", session.resource.as_deref().ok_or(())?),
            ])
    } else {
        let redirect = config::env_or_dotenv("GITHUB_OAUTH_REDIRECT_URI")
            .unwrap_or_else(|| super::DEFAULT_CALLBACK.into());
        let (id, secret) = github_config().map_err(|_| ())?;
        http.post(GITHUB_TOKEN)
            .map_err(|_| ())?
            .header("accept", "application/json")
            .form(&[
                ("client_id", id.as_str()),
                ("client_secret", secret.as_str()),
                ("code", code),
                ("redirect_uri", redirect.as_str()),
                ("code_verifier", verifier()?),
            ])
    };
    let payload = bounded_json(send(request).await?).await?;
    if payload["error"]
        .as_str()
        .is_some_and(|error| !error.is_empty())
    {
        return Err(());
    }
    let grant: TokenGrant = serde_json::from_value(payload).map_err(|_| ())?;
    if grant.access_token.is_empty() {
        return Err(());
    }
    let login = if session.is_dynamic() {
        None
    } else {
        let profile = send(
            http.get(GITHUB_USER)
                .map_err(|_| ())?
                .header("accept", "application/vnd.github+json")
                .bearer_auth(&grant.access_token)
                .header("x-github-api-version", "2022-11-28"),
        )
        .await?;
        let profile = bounded_json(profile).await?;
        Some(
            profile["login"]
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or(())?
                .to_owned(),
        )
    };
    Ok((grant, login))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_locations_follow_the_resource_challenge_and_issuer_path() {
        assert_eq!(
            resource_metadata_urls("https://example.test/mcp", "").unwrap(),
            [
                "https://example.test/.well-known/oauth-protected-resource/mcp",
                "https://example.test/.well-known/oauth-protected-resource"
            ]
        );
        assert_eq!(
            resource_metadata_urls(
                "https://example.test/mcp",
                "Bearer resource_metadata=\"https://example.test/metadata\""
            )
            .unwrap(),
            ["https://example.test/metadata"]
        );
        assert!(
            resource_metadata_urls(
                "https://example.test/mcp",
                "Bearer resource_metadata=\"http://example.test/metadata\""
            )
            .is_err()
        );
        assert_eq!(
            issuer_metadata_urls("https://example.test/tenant/").unwrap(),
            [
                "https://example.test/.well-known/oauth-authorization-server/tenant",
                "https://example.test/.well-known/openid-configuration/tenant",
                "https://example.test/tenant/.well-known/openid-configuration"
            ]
        );
    }
}
