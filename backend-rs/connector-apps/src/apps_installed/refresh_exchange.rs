// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Connector OAuth refresh HTTP exchange and grant validation.

use super::*;

/// The refresh request body, in the order the source sends it.
pub(super) fn refresh_form<'a>(
    client: &'a StoredClient,
    refresh_token: &'a str,
) -> Vec<(&'a str, &'a str)> {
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

impl TokenRequest {
    pub(super) async fn exchange(
        &self,
        connector: &str,
        config: &OAuthConfig,
        refresh_token: &str,
    ) -> Result<TokenGrant, RefreshError> {
        let configured = match self {
            Self::Configured(client) => Some(*client),
            _ => None,
        };
        exchange(
            connector,
            self.endpoint(config),
            &self.form(refresh_token),
            configured,
        )
        .await
    }
}

#[cfg(test)]
pub(super) async fn request_tokens(
    connector: &str,
    endpoint: &str,
    form: &[(&str, &str)],
) -> Result<TokenGrant, RefreshError> {
    exchange(connector, endpoint, form, None).await
}

/// Configuration errors and malformed responses do not revoke a grant.
async fn exchange(
    connector: &str,
    endpoint: &str,
    form: &[(&str, &str)],
    configured: Option<&OAuthClient>,
) -> Result<TokenGrant, RefreshError> {
    let exchange = TokenExchangeLog::new(connector, endpoint, form);
    let response = match send_token_request(
        endpoint,
        form,
        connector != GITHUB_SLUG && configured.is_none(),
        crate::oauth::personal::custom(connector),
        configured,
    )
    .await
    {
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
    issued_grant(&body).await.map_err(|error| {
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
    custom: bool,
    configured: Option<&OAuthClient>,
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
    let client = if custom {
        crate::oauth::personal::client(endpoint)
            .await
            .map_err(|_| "build_client")?
    } else {
        HttpClient::builder()
            .connect_timeout(REFRESH_TIMEOUT)
            .read_timeout(REFRESH_TIMEOUT)
            .configure(|builder| {
                let builder = builder.redirect(policy);
                if configured.is_some() {
                    builder.no_proxy()
                } else {
                    builder
                }
            })
            .build()
            .map_err(|_| "build_client")?
    };
    // Keep the grant out of slow logs while preserving the caller context.
    let request = client
        .with_context(&brz_ctx::Context::current())
        .post(endpoint)
        .map_err(|_| "build_request")?
        .header("accept", "application/json")
        .header("accept-encoding", "identity")
        .header("connection", "keep-alive")
        .header("user-agent", crate::apps_installed::SOURCE_USER_AGENT)
        .timeout(REFRESH_TIMEOUT);
    let request = match configured {
        Some(client) => client.authenticate(request, form)?,
        None => request.form(&form),
    };
    request
        .send_without_slow_log()
        .await
        .map(brz_http::Response::into_reqwest)
        .map_err(|error| {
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
fn grant_fields(payload: &Value) -> Result<(TokenGrant, Option<i64>), RefreshError> {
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
    let lifetime = match payload.get("expires_in") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_i64()
                .or_else(|| value.as_str().and_then(|value| value.trim().parse().ok()))
                .filter(|seconds| *seconds >= 0)
                .ok_or_else(|| RefreshError::Provider("OAuth token expiry is invalid".into()))?,
        ),
    };
    Ok((
        TokenGrant {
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
            expires_at: None,
        },
        lifetime,
    ))
}

fn expiry(issued: NaiveDateTime, seconds: i64) -> Result<NaiveDateTime, RefreshError> {
    ChronoDuration::try_seconds(seconds)
        .and_then(|duration| issued.checked_add_signed(duration))
        .filter(|date| date.year() <= 9999)
        .ok_or_else(|| RefreshError::Provider("OAuth token expiry is invalid".into()))
}

async fn issued_grant(payload: &Value) -> Result<TokenGrant, RefreshError> {
    let (mut grant, lifetime) = grant_fields(payload)?;
    if let Some(seconds) = lifetime {
        let issued = Utc::now();
        grant.expires_at = Some(expiry(issued.naive_utc(), seconds)?);
    }
    Ok(grant)
}

#[cfg(test)]
pub(super) fn parse_grant(payload: &Value) -> Result<TokenGrant, RefreshError> {
    let (mut grant, lifetime) = grant_fields(payload)?;
    grant.expires_at = lifetime
        .map(|seconds| expiry(Utc::now().naive_utc(), seconds))
        .transpose()?;
    Ok(grant)
}

/// `scope.replace(",", " ").split()` with empties dropped.
fn parse_scope(value: &str) -> Vec<String> {
    value
        .replace(',', " ")
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn configured_refresh_uses_local_client_auth_and_accepts_rotated_grants() {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
        static PROFILE: OnceLock<OAuthClient> = OnceLock::new();
        let client = PROFILE.get_or_init(|| {
            let mut client: OAuthClient = serde_json::from_value(json!({
                "client_id": "example",
                "authorization_endpoint": "https://id.example/authorize",
                "token_endpoint": endpoint,
                "scope": "read",
                "pkce": true,
                "token_auth_method": "client_secret_post"
            }))
            .unwrap();
            client.client_secret = "example+key".into();
            client
        });
        let request = TokenRequest::Configured(client);
        let config = OAuthConfig {
            github_client_id: String::new(),
            github_client_key: String::new(),
            github_token_endpoint: String::new(),
        };
        let server = verify_refresh(listener);
        let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(request.exchange("ap-example", &config, "old"), server)
        })
        .await
        .unwrap();
        let grant = result.unwrap();
        assert_eq!(grant.access_token, "new");
        assert_eq!(grant.refresh_token.as_deref(), Some("rotated"));
        assert!(grant.expires_at.is_some());
    }

    async fn verify_refresh(listener: tokio::net::TcpListener) {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        let mut socket = BufReader::new(listener.accept().await.unwrap().0);
        let mut length = 0;
        loop {
            let mut header = String::new();
            assert!(socket.read_line(&mut header).await.unwrap() > 0);
            if header == "\r\n" {
                break;
            }
            if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                length = value.trim().parse().unwrap();
            }
        }
        let mut body = vec![0; length];
        socket.read_exact(&mut body).await.unwrap();
        let fields =
            url::form_urlencoded::parse(&body).collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(fields["grant_type"], "refresh_token");
        assert_eq!(fields["refresh_token"], "old");
        assert_eq!(fields["client_id"], "example");
        assert_eq!(fields["client_secret"], "example+key");
        assert!(!fields.contains_key("resource"));
        let response = r#"{"access_token":"new","refresh_token":"rotated","expires_in":"3600"}"#;
        socket
            .get_mut()
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
                    response.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }

    #[test]
    fn issued_time_retains_microseconds_across_day_boundary() {
        let issued = "2025-03-31T23:59:59.123456".parse().unwrap();
        let expected = "2025-04-01T00:00:01.123456"
            .parse::<NaiveDateTime>()
            .unwrap();
        assert_eq!(expiry(issued, 2).unwrap(), expected);
        assert!(expiry(issued, i64::MAX).is_err());
    }

    #[tokio::test]
    async fn missing_expiry_keeps_grant_unbounded() {
        let grant = issued_grant(&json!({"access_token":"fixture"}))
            .await
            .unwrap();
        assert_eq!(grant.expires_at, None);
    }
}
