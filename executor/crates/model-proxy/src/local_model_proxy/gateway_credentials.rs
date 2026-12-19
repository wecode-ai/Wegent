use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use sha2::{Digest, Sha256};

use crate::config::device::ConnectionConfig;

use super::{HttpError, LocalModelProxyUpstream, StatusCode};

#[derive(Clone)]
pub struct GatewayCredentials {
    snapshot: Arc<Mutex<Option<ConnectionConfig>>>,
    backend_url: String,
    request_url: String,
    owner_url: String,
    user_id: i64,
    verified_token: Arc<Mutex<Option<[u8; 32]>>>,
}

impl GatewayCredentials {
    pub fn new(
        snapshot: Arc<Mutex<Option<ConnectionConfig>>>,
        backend_url: String,
        request_url: String,
        owner_url: String,
        user_id: i64,
    ) -> Self {
        Self {
            snapshot,
            backend_url,
            request_url,
            owner_url,
            user_id,
            verified_token: Arc::new(Mutex::new(None)),
        }
    }

    pub(super) fn matches(&self, upstream: &LocalModelProxyUpstream) -> bool {
        upstream.api_format == "openai-responses"
            && upstream.resolved_request_url() == self.request_url
    }

    pub(super) fn same_connection(&self, other: &Self) -> bool {
        self.user_id == other.user_id
            && self.backend_url == other.backend_url
            && self.request_url == other.request_url
            && Arc::ptr_eq(&self.snapshot, &other.snapshot)
    }

    pub async fn verify(&self) -> Result<(), HttpError> {
        let client = super::upstream_transport::proxy_client_without_redirects(None)?;
        self.current_token(&client).await.map(|_| ())
    }

    pub(super) async fn current_token(
        &self,
        client: &reqwest::Client,
    ) -> Result<String, HttpError> {
        let token = self.connected_token().ok_or_else(unavailable)?;
        let digest = Sha256::digest(token.as_bytes()).into();
        if *self.verified_token.lock().map_err(|_| unavailable())? != Some(digest) {
            let response = client
                .get(&self.owner_url)
                .bearer_auth(&token)
                .timeout(Duration::from_secs(5))
                .send()
                .await
                .and_then(reqwest::Response::error_for_status)
                .map_err(|_| unavailable())?;
            let owner = response
                .json::<serde_json::Value>()
                .await
                .map_err(|_| unavailable())?;
            if owner["id"].as_i64() != Some(self.user_id) {
                return Err(unavailable());
            }
            *self.verified_token.lock().map_err(|_| unavailable())? = Some(digest);
        }
        if self.connected_token().as_deref() != Some(token.as_str()) {
            return Err(unavailable());
        }
        Ok(token)
    }

    fn connected_token(&self) -> Option<String> {
        self.snapshot.lock().ok().and_then(|connection| {
            let connection = connection.as_ref()?;
            (connection.authenticated_user_id == Some(self.user_id)
                && connection.backend_url == self.backend_url
                && connection.auth_token.starts_with("wg-"))
            .then(|| connection.auth_token.clone())
        })
    }
}

fn unavailable() -> HttpError {
    HttpError {
        status: StatusCode::UNAUTHORIZED,
        detail: "The model gateway's connected account is no longer available".to_owned(),
    }
}

impl std::fmt::Debug for GatewayCredentials {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GatewayCredentials")
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Bytes,
        http::HeaderMap,
        routing::{get, post},
        Json, Router,
    };
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn active_route_uses_rotated_gateway_token_but_never_switches_accounts() {
        let path = "/api/runtime-work/llm-responses-proxy/responses";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_url = format!("http://{}", listener.local_addr().unwrap());
        let accepted = Arc::new(AtomicUsize::new(0));
        let gateway_calls = Arc::clone(&accepted);
        let gateway = Router::new()
            .route(
                "/api/devices/runtime-owner",
                get(|| async { Json(json!({"id": 7})) }),
            )
            .route(
                path,
                post(move |headers: HeaderMap| {
                    let calls = Arc::clone(&gateway_calls);
                    async move {
                        let expected = match calls.fetch_add(1, Ordering::Relaxed) {
                            0 => "Bearer wg-before-rotation",
                            _ => "Bearer wg-after-rotation",
                        };
                        if headers
                            .get("authorization")
                            .and_then(|value| value.to_str().ok())
                            == Some(expected)
                        {
                            StatusCode::OK
                        } else {
                            StatusCode::UNAUTHORIZED
                        }
                    }
                }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, gateway).await.unwrap() });
        let snapshot = Arc::new(Mutex::new(Some(ConnectionConfig {
            authenticated_user_id: Some(7),
            backend_url: backend_url.clone(),
            auth_token: "wg-before-rotation".to_owned(),
            ..Default::default()
        })));
        let request_url = format!("{backend_url}{path}");
        let owner_url = format!("{backend_url}/api/devices/runtime-owner");
        let upstream = super::super::upstream_from_model_config(&json!({
            "base_url": backend_url,
            "request_url": request_url,
            "api_key": "short-lived-session",
            "proxy_url": "http://127.0.0.1:1",
        }))
        .unwrap()
        .unwrap();
        let mismatched = super::super::register_codex_route(
            "cloud-gateway-mismatched-path-test",
            upstream.clone(),
            None,
            Some(GatewayCredentials::new(
                Arc::clone(&snapshot),
                backend_url.clone(),
                "https://example.invalid/responses".to_owned(),
                owner_url.clone(),
                7,
            )),
        );
        assert!(super::super::registry().lock().unwrap().routes[&mismatched]
            .gateway_credentials
            .is_none());
        super::super::unregister(&mismatched);

        let scope = "cloud-gateway-rotation-test";
        let credentials = GatewayCredentials::new(
            Arc::clone(&snapshot),
            backend_url,
            request_url,
            owner_url,
            7,
        );
        let token = super::super::register_codex_route(
            scope,
            upstream.clone(),
            None,
            Some(credentials.clone()),
        );
        let send = |thread: &str| {
            let body = Bytes::from(
                json!({
                    "model": "m", "input": "hi", "stream": false,
                    "client_metadata": { "thread_id": thread },
                })
                .to_string(),
            );
            let identity = super::super::request_thread_identity(&body);
            super::super::handlers::handle_for_token(
                token.clone(),
                HeaderMap::new(),
                body,
                identity,
            )
        };

        let parent = "cloud-gateway-parent";
        let prediction = "cloud-gateway-prediction";
        super::super::bind_thread(&token, parent).unwrap();
        assert_eq!(send(parent).await.unwrap().status(), StatusCode::OK);
        snapshot.lock().unwrap().as_mut().unwrap().auth_token = "wg-after-rotation".to_owned();
        let resumed = super::super::register_codex_route(
            scope,
            upstream.clone(),
            None,
            Some(credentials.clone()),
        );
        assert_eq!(resumed, token);

        let mut other_credentials = credentials.clone();
        other_credentials.user_id = 8;
        let other = super::super::register_codex_route(
            scope,
            upstream.clone(),
            None,
            Some(other_credentials),
        );
        assert_ne!(other, token);
        let unbound = super::super::register_with_vision_sidecar(scope, upstream.clone(), None);
        assert_ne!(unbound, other);

        let harness_scope = "harness-conflicting-gateway-scope-test";
        let bound = super::super::register_codex_route(
            harness_scope,
            upstream.clone(),
            None,
            Some(credentials),
        );
        let harness = super::super::register_harness(harness_scope, upstream.clone());
        assert_ne!(harness, bound);
        super::super::unregister_harness(&harness);
        super::super::unregister(&bound);

        assert_eq!(send(parent).await.unwrap().status(), StatusCode::OK);
        super::super::unregister(&resumed);
        super::super::unregister(&token);
        assert_eq!(
            send(parent).await.unwrap_err().status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            super::super::bind_prediction_thread("unused-prepared-route", parent, prediction)
                .unwrap(),
            token,
        );
        assert_eq!(send(prediction).await.unwrap().status(), StatusCode::OK);
        snapshot
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .authenticated_user_id = Some(8);
        assert_eq!(
            send(prediction).await.unwrap_err().status,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(accepted.load(Ordering::Relaxed), 3);

        super::super::unregister(&token);
        super::super::unregister(&other);
        super::super::unregister(&unbound);
        server.abort();
    }
}
