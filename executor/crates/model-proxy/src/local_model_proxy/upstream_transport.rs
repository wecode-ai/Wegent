use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use super::*;

const MAX_CACHED_PROXY_CLIENTS: usize = 32;

const FORWARDED_OFFICIAL_AUTH_HEADERS: [&str; 5] = [
    "authorization",
    "chatgpt-account-id",
    "openai-organization",
    "openai-project",
    "x-openai-actor-authorization",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ProxyClientProfile {
    Default,
    NoRedirects,
    NoRedirectsWithTimeout,
    WebSocketHttp1,
}

pub(super) fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())?
        .trim();
    let mut parts = auth.split_whitespace();
    if parts.next()?.eq_ignore_ascii_case("Bearer") {
        parts.next().map(str::to_owned)
    } else {
        None
    }
}

pub(super) fn proxy_client(proxy_url: Option<&str>) -> Result<reqwest::Client, HttpError> {
    cached_proxy_client(ProxyClientProfile::Default, proxy_url)
}

pub(super) fn proxy_client_without_redirects(
    proxy_url: Option<&str>,
) -> Result<reqwest::Client, HttpError> {
    cached_proxy_client(ProxyClientProfile::NoRedirects, proxy_url)
}

pub(super) fn proxy_client_without_redirects_with_timeout(
    proxy_url: Option<&str>,
) -> Result<reqwest::Client, HttpError> {
    cached_proxy_client(ProxyClientProfile::NoRedirectsWithTimeout, proxy_url)
}

pub(super) fn proxy_websocket_client(
    proxy_url: Option<&str>,
) -> Result<reqwest::Client, HttpError> {
    cached_proxy_client(ProxyClientProfile::WebSocketHttp1, proxy_url)
}

#[derive(Default)]
struct BoundedProxyClientCache {
    tick: u64,
    entries: HashMap<(ProxyClientProfile, String), (reqwest::Client, u64)>,
}

impl BoundedProxyClientCache {
    fn get(&mut self, key: &(ProxyClientProfile, String)) -> Option<reqwest::Client> {
        let entry = self.entries.get_mut(key)?;
        self.tick = self.tick.wrapping_add(1);
        entry.1 = self.tick;
        Some(entry.0.clone())
    }

    fn insert(
        &mut self,
        key: (ProxyClientProfile, String),
        client: reqwest::Client,
    ) -> reqwest::Client {
        if let Some(existing) = self.get(&key) {
            return existing;
        }
        if self.entries.len() >= MAX_CACHED_PROXY_CLIENTS {
            if let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, (_, last_used))| *last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&lru_key);
            }
        }
        self.tick = self.tick.wrapping_add(1);
        self.entries.insert(key, (client.clone(), self.tick));
        client
    }
}

/// Reuse `reqwest::Client` instances across requests so rustls native root
/// certificates are loaded once and upstream HTTP connection pools are shared
/// instead of rebuilding TLS verification state on every model request.
fn cached_proxy_client(
    profile: ProxyClientProfile,
    proxy_url: Option<&str>,
) -> Result<reqwest::Client, HttpError> {
    let normalized_proxy = proxy_url.map(str::trim).filter(|value| !value.is_empty());
    let Some(proxy_url) = normalized_proxy else {
        return direct_proxy_client(profile);
    };
    static PROXY_CLIENTS: OnceLock<Mutex<BoundedProxyClientCache>> = OnceLock::new();
    let cache = PROXY_CLIENTS.get_or_init(|| Mutex::new(BoundedProxyClientCache::default()));
    let key = (profile, proxy_url.to_owned());
    if let Some(client) = cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key)
    {
        return Ok(client);
    }
    let client = build_proxy_client(profile, Some(proxy_url))?;
    let mut guard = cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(guard.insert(key, client))
}

fn direct_proxy_client(profile: ProxyClientProfile) -> Result<reqwest::Client, HttpError> {
    static DEFAULT: (OnceLock<reqwest::Client>, Mutex<()>) = (OnceLock::new(), Mutex::new(()));
    static NO_REDIRECTS: (OnceLock<reqwest::Client>, Mutex<()>) = (OnceLock::new(), Mutex::new(()));
    static NO_REDIRECTS_WITH_TIMEOUT: (OnceLock<reqwest::Client>, Mutex<()>) =
        (OnceLock::new(), Mutex::new(()));
    static WEBSOCKET_HTTP1: (OnceLock<reqwest::Client>, Mutex<()>) =
        (OnceLock::new(), Mutex::new(()));

    let (slot, init_lock) = match profile {
        ProxyClientProfile::Default => &DEFAULT,
        ProxyClientProfile::NoRedirects => &NO_REDIRECTS,
        ProxyClientProfile::NoRedirectsWithTimeout => &NO_REDIRECTS_WITH_TIMEOUT,
        ProxyClientProfile::WebSocketHttp1 => &WEBSOCKET_HTTP1,
    };
    if let Some(client) = slot.get() {
        return Ok(client.clone());
    }
    let _guard = init_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(client) = slot.get() {
        return Ok(client.clone());
    }
    let client = build_proxy_client(profile, None)?;
    let _ = slot.set(client.clone());
    Ok(client)
}

fn build_proxy_client(
    profile: ProxyClientProfile,
    proxy_url: Option<&str>,
) -> Result<reqwest::Client, HttpError> {
    let builder = proxy_client_builder(proxy_url)?;
    let builder = match profile {
        ProxyClientProfile::Default => builder.timeout(Duration::from_secs(
            LOCAL_MODEL_PROXY_REQUEST_TIMEOUT_SECONDS,
        )),
        ProxyClientProfile::NoRedirects => builder.redirect(reqwest::redirect::Policy::none()),
        ProxyClientProfile::NoRedirectsWithTimeout => builder
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(
                LOCAL_MODEL_PROXY_REQUEST_TIMEOUT_SECONDS,
            )),
        ProxyClientProfile::WebSocketHttp1 => builder
            .redirect(reqwest::redirect::Policy::none())
            .http1_only()
            .timeout(Duration::from_secs(
                LOCAL_MODEL_PROXY_REQUEST_TIMEOUT_SECONDS,
            )),
    };
    builder.build().map_err(|error| HttpError {
        status: StatusCode::BAD_GATEWAY,
        detail: format!("Failed to configure local model proxy client: {error}"),
    })
}

fn proxy_client_builder(proxy_url: Option<&str>) -> Result<reqwest::ClientBuilder, HttpError> {
    let Some(proxy_url) = proxy_url.map(str::trim).filter(|value| !value.is_empty()) else {
        // The executor hydrates the user's login-shell environment, which may
        // export proxy variables for unrelated tooling. Reaching the backend
        // must depend only on the configured upstream, never on that shell.
        return Ok(reqwest::Client::builder().no_proxy());
    };
    Ok(
        reqwest::Client::builder().proxy(reqwest::Proxy::all(proxy_url).map_err(|error| {
            HttpError {
                status: StatusCode::BAD_GATEWAY,
                detail: format!("Invalid local model proxy URL: {error}"),
            }
        })?),
    )
}

pub(super) async fn send_upstream_request_with_rate_limit_retry(
    client: &reqwest::Client,
    upstream: &LocalModelProxyUpstream,
    gateway_credentials: Option<&GatewayCredentials>,
    request_url: &str,
    request_body: &[u8],
    incoming_headers: &HeaderMap,
    mut retry_wait: Option<retry_notifications::RetryWait>,
) -> Result<reqwest::Response, HttpError> {
    for retry_count in 0..=MAX_RATE_LIMIT_RETRIES {
        let request = build_upstream_request(
            client,
            upstream,
            request_url,
            request_body,
            incoming_headers,
        );
        let response = if let Some(credentials) = gateway_credentials {
            let mut request = request
                .timeout(Duration::from_secs(
                    LOCAL_MODEL_PROXY_REQUEST_TIMEOUT_SECONDS,
                ))
                .build()
                .map_err(upstream_transport_error)?;
            credentials.authenticate(client, &mut request).await?;
            client.execute(request).await
        } else {
            request.send().await
        }
        .map_err(upstream_transport_error)?;
        // Official subscription rate limits are durable quota events owned by
        // the Executor. Retrying them here hides the reset window and turns a
        // quota error into an immediate model continuation.
        if upstream.uses_native_chatgpt_auth()
            || response.status() != reqwest::StatusCode::TOO_MANY_REQUESTS
            || retry_count == MAX_RATE_LIMIT_RETRIES
        {
            return Ok(response);
        }

        let delay = rate_limit_retry_delay(response.headers(), retry_count);
        if let Some(wait) = retry_wait.as_mut() {
            wait.waiting();
        }
        log_executor_event(
            "local model proxy rate limited; retrying",
            &[
                ("api_format", upstream.api_format.clone()),
                ("retry", (retry_count + 1).to_string()),
                ("max_retries", MAX_RATE_LIMIT_RETRIES.to_string()),
                ("delay_ms", delay.as_millis().to_string()),
            ],
        );
        tokio::time::sleep(delay).await;
    }

    unreachable!("rate limit retry loop always returns a response")
}

fn upstream_transport_error(error: reqwest::Error) -> HttpError {
    HttpError {
        status: StatusCode::BAD_GATEWAY,
        detail: format!("Local model proxy request failed: {error:#}"),
    }
}

pub(super) fn build_upstream_request(
    client: &reqwest::Client,
    upstream: &LocalModelProxyUpstream,
    request_url: &str,
    request_body: &[u8],
    incoming_headers: &HeaderMap,
) -> reqwest::RequestBuilder {
    let native_chatgpt_auth = upstream.uses_native_chatgpt_auth();
    let mut request = client
        .post(request_url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .body(request_body.to_vec());
    if !native_chatgpt_auth {
        request = request.bearer_auth(&upstream.api_key);
    }
    if upstream.api_format == "anthropic-messages" {
        request = request
            .header("x-api-key", &upstream.api_key)
            .header("anthropic-version", "2023-06-01");
    }
    with_upstream_headers(request, upstream, incoming_headers)
}

pub(super) fn with_upstream_headers(
    mut request: reqwest::RequestBuilder,
    upstream: &LocalModelProxyUpstream,
    incoming_headers: &HeaderMap,
) -> reqwest::RequestBuilder {
    if upstream.uses_native_chatgpt_auth() {
        for name in FORWARDED_OFFICIAL_AUTH_HEADERS {
            if let Some(value) = incoming_headers.get(name) {
                request = request.header(name, value);
            }
        }
    }
    for name in FORWARDED_CODEX_REQUEST_HEADERS {
        if let Some(value) = incoming_headers.get(name) {
            request = request.header(name, value);
        }
    }
    for (key, value) in &upstream.default_headers {
        request = request.header(key, value);
    }
    request
}

pub(super) fn detect_upstream_error_code(response_body: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(response_body);
    [
        "invalid_encrypted_content",
        "context_length_exceeded",
        "rate_limit_exceeded",
    ]
    .into_iter()
    .find(|code| text.contains(code))
    .map(str::to_owned)
}

pub(super) fn is_event_stream_content_type(content_type: Option<&str>) -> bool {
    content_type.is_some_and(|value| value.to_ascii_lowercase().contains("text/event-stream"))
}

pub(super) fn rate_limit_retry_delay(
    headers: &reqwest::header::HeaderMap,
    retry_count: u32,
) -> Duration {
    let retry_after = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_retry_after);
    retry_after
        .unwrap_or_else(|| configured_rate_limit_delay(retry_count))
        .min(MAX_RATE_LIMIT_RETRY_DELAY)
}

pub(super) fn parse_retry_after(value: &str) -> Option<Duration> {
    let value = value.trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let retry_at = httpdate::parse_http_date(value).ok()?;
    Some(
        retry_at
            .duration_since(SystemTime::now())
            .unwrap_or(Duration::ZERO),
    )
}

pub(super) fn configured_rate_limit_delay(retry_count: u32) -> Duration {
    RATE_LIMIT_RETRY_DELAYS
        .get(retry_count as usize)
        .copied()
        .unwrap_or(MAX_RATE_LIMIT_RETRY_DELAY)
}

pub(super) fn safe_url(value: &str) -> String {
    reqwest::Url::parse(value)
        .ok()
        .and_then(|url| {
            let host = url.host_str()?;
            let port = url
                .port()
                .map(|port| format!(":{port}"))
                .unwrap_or_default();
            Some(format!("{}://{}{}{}", url.scheme(), host, port, url.path()))
        })
        .unwrap_or_else(|| "<invalid-url>".to_owned())
}

#[cfg(test)]
mod tests {
    use axum::http::{header, HeaderMap, HeaderValue};
    use serde_json::json;

    use super::*;

    fn upstream(base_url: &str, api_key: &str) -> LocalModelProxyUpstream {
        upstream_from_model_config(&json!({
            "base_url": base_url,
            "api_key": api_key
        }))
        .unwrap()
        .unwrap()
    }

    #[test]
    fn official_chatgpt_forwards_native_oauth_headers_without_logging_values() {
        let upstream = upstream(
            crate::local_model_proxy::OFFICIAL_CHATGPT_CODEX_BASE_URL,
            "",
        );
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer native-oauth"),
        );
        headers.insert("chatgpt-account-id", HeaderValue::from_static("account-1"));

        let request = build_upstream_request(
            &reqwest::Client::new(),
            &upstream,
            &upstream.resolved_request_url(),
            b"{}",
            &headers,
        )
        .build()
        .unwrap();

        assert_eq!(
            request.headers()[header::AUTHORIZATION],
            "Bearer native-oauth"
        );
        assert_eq!(request.headers()["chatgpt-account-id"], "account-1");
    }

    #[test]
    fn official_chatgpt_with_explicit_api_key_uses_bearer_auth() {
        let upstream = upstream(
            crate::local_model_proxy::OFFICIAL_CHATGPT_CODEX_BASE_URL,
            "explicit-key",
        );
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer native-oauth"),
        );
        headers.insert("chatgpt-account-id", HeaderValue::from_static("account-1"));

        let request = build_upstream_request(
            &reqwest::Client::new(),
            &upstream,
            &upstream.resolved_request_url(),
            b"{}",
            &headers,
        )
        .build()
        .unwrap();

        assert_eq!(
            request.headers()[header::AUTHORIZATION],
            "Bearer explicit-key"
        );
        assert!(request.headers().get("chatgpt-account-id").is_none());
    }

    #[test]
    fn configured_upstreams_keep_the_provider_bearer_token() {
        let upstream = upstream("https://models.example/v1", "model-key");

        let request = build_upstream_request(
            &reqwest::Client::new(),
            &upstream,
            &upstream.resolved_request_url(),
            b"{}",
            &HeaderMap::new(),
        )
        .build()
        .unwrap();

        assert_eq!(request.headers()[header::AUTHORIZATION], "Bearer model-key");
    }

    #[test]
    fn proxy_clients_reuse_cached_instances_and_validate_proxy_urls() {
        assert!(proxy_client(Some("not a proxy url")).is_err());

        // Warm once, then verify repeated calls do not rebuild TLS root stores.
        let _ = proxy_client(None).unwrap();
        let _ = proxy_client_without_redirects(None).unwrap();
        let _ = proxy_client_without_redirects_with_timeout(None).unwrap();
        let _ = proxy_websocket_client(None).unwrap();
        let _ = proxy_client(Some("http://127.0.0.1:8080")).unwrap();

        let started = Instant::now();
        for _ in 0..100 {
            let _ = proxy_client(None).unwrap();
            let _ = proxy_client_without_redirects(None).unwrap();
            let _ = proxy_client_without_redirects_with_timeout(None).unwrap();
            let _ = proxy_websocket_client(None).unwrap();
            let _ = proxy_client(Some("http://127.0.0.1:8080")).unwrap();
        }
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "cached proxy_client lookups should be O(1), took {:?}",
            started.elapsed()
        );
    }
}
