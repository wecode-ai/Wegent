// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

const GOOGLE: &str = "https://generativelanguage.googleapis.com";

#[derive(Clone)]
pub(super) struct Client {
    http: reqwest::Client,
    key: HeaderValue,
    origin: Arc<str>,
}

impl HarnessTurnRoute {
    pub fn gemini(key: &[u8]) -> io::Result<Self> {
        Self::gemini_at(key, GOOGLE)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn gemini_for_test(key: &[u8], port: u16) -> io::Result<Self> {
        Self::gemini_at(key, &format!("http://127.0.0.1:{port}"))
    }

    fn gemini_at(key: &[u8], origin: &str) -> io::Result<Self> {
        // Pool connections across turns. Credentials belong only to the route.
        static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
        let http = match HTTP.get() {
            Some(client) => client,
            None => {
                let client = Self::client(None)?;
                HTTP.get_or_init(|| client)
            }
        };
        let mut key =
            HeaderValue::from_bytes(key).map_err(|_| io::Error::other("Invalid Gemini API key"))?;
        key.set_sensitive(true);
        Self::register(Target::Gemini(Client {
            http: http.clone(),
            key,
            origin: origin.into(),
        }))
    }
}

pub(super) struct Operation(String);

impl Operation {
    // Build the Google URL from a single validated model operation. Never relay
    // a caller's origin, path, query (including ?key=), credentials or headers.
    pub(super) fn parse(value: &str) -> Option<Self> {
        let (model, method) = value.split_once(':')?;
        if !model.starts_with("gemini-")
            || model.len() > 128
            || !model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
        {
            return None;
        }
        let query = match method {
            "streamGenerateContent" => "?alt=sse",
            "generateContent" | "countTokens" => "",
            _ => return None,
        };
        Some(Self(format!("/v1beta/models/{value}{query}")))
    }
}

impl Client {
    pub(super) async fn forward(&self, operation: Operation, body: Bytes) -> Response {
        let body = if crate::away_mode::enabled() {
            match crate::away_mode::Harness::Gemini.prepare(body) {
                Ok(body) => body,
                Err(error) => return error.into_response(),
            }
        } else {
            body
        };
        let result = self
            .http
            .post(format!("{}{}", self.origin, operation.0))
            .header("x-goog-api-key", self.key.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .body(body)
            .send()
            .await;
        let Ok(response) = result else {
            return StatusCode::BAD_GATEWAY.into_response();
        };
        let status = response.status();
        if status.is_redirection() {
            return StatusCode::BAD_GATEWAY.into_response();
        }
        let content_type = response.headers().get(header::CONTENT_TYPE).cloned();
        let mut output = Response::new(Body::from_stream(response.bytes_stream()));
        if let Some(value) = content_type {
            output.headers_mut().insert(header::CONTENT_TYPE, value);
        }
        *output.status_mut() = status;
        output
    }
}

#[cfg(test)]
pub(super) async fn verify_gemini_route() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = Router::new().route(
        "/v1beta/models/{operation}",
        post(
            |uri: axum::http::Uri, headers: HeaderMap, body: Bytes| async move {
                assert_eq!(uri.query(), Some("alt=sse"));
                assert_eq!(headers["x-goog-api-key"], "test-secret");
                assert!(!headers.contains_key(header::AUTHORIZATION));
                assert!(!headers.contains_key("x-test-header"));
                if body == "redirect" {
                    return axum::response::Redirect::temporary("/other").into_response();
                }
                ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
            },
        ),
    );
    let server = tokio::spawn(async move { axum::serve(listener, fixture).await.unwrap() });
    let route = HarnessTurnRoute::gemini_for_test(b"test-secret", port).unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let url = format!(
        "{}/v1beta/models/gemini-test:streamGenerateContent",
        route.base_url()
    );
    let response = client
        .post(format!("{url}?key=wrong&alt=json"))
        .header("x-goog-api-key", "placeholder")
        .header("x-test-header", "local")
        .bearer_auth("local")
        .body("payload")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "text/event-stream"
    );
    assert_eq!(response.bytes().await.unwrap(), "payload");
    assert_eq!(
        client
            .post(&url)
            .body("redirect")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_GATEWAY
    );
    for path in [
        "v1/messages",
        "v1/chat/completions",
        "v1beta/models/gemini-test:delete",
        "v1beta/models/gemini-%2Fother:generateContent",
    ] {
        let response = client
            .post(format!("{}/{path}", route.base_url()))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
    drop(route);
    assert_eq!(
        client.post(url).send().await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    server.abort();
}
