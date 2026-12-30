use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use futures_util::future::{ready, BoxFuture, FutureExt, Shared};
use sha2::{Digest, Sha256};

use crate::config::device::ConnectionConfig;

use super::{HttpError, LocalModelProxyUpstream, StatusCode};

struct OwnerCheck {
    digest: [u8; 32],
    owner: Shared<BoxFuture<'static, Option<i64>>>,
}

// One slot per runtime connection. Share account verification across tasks,
// never execution proofs, selected models, or task restrictions.
#[derive(Clone, Default)]
pub struct GatewayOwnerCache(Arc<Mutex<Option<Arc<OwnerCheck>>>>);

#[derive(Clone)]
pub struct GatewayCredentials {
    snapshot: Arc<Mutex<Option<ConnectionConfig>>>,
    backend_url: String,
    request_url: String,
    owner_url: String,
    user_id: i64,
    owner_check: GatewayOwnerCache,
    execution: Option<Arc<str>>,
    restriction: Option<reqwest::header::HeaderValue>,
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
            owner_check: GatewayOwnerCache::default(),
            execution: None,
            restriction: None,
        }
    }

    pub fn with_owner_cache(mut self, cache: GatewayOwnerCache) -> Self {
        self.owner_check = cache;
        self
    }

    fn owner_digest(&self, token: &str) -> [u8; 32] {
        let mut digest = Sha256::new();
        digest.update(self.user_id.to_be_bytes());
        for value in [&*self.backend_url, &*self.owner_url, token] {
            digest.update(value.len().to_be_bytes());
            digest.update(value.as_bytes());
        }
        digest.finalize().into()
    }

    pub fn bind_execution(mut self, binding: &str) -> Self {
        self.execution = Some(Arc::from(binding));
        self
    }

    /// Keep the normal account bearer. Only the gateway receives the extra
    /// access constraint, never the native provider, user config or tools.
    pub fn restrict_to_task(mut self, proof: &str, task: &str) -> Result<Self, String> {
        if self.execution.is_some() || task.is_empty() {
            return Err("Invalid personal task restriction".into());
        }
        let mut value = reqwest::header::HeaderValue::from_str(&format!("{proof}~{task}"))
            .map_err(|_| "Invalid personal task restriction")?;
        value.set_sensitive(true);
        self.restriction = Some(value);
        Ok(self)
    }

    pub(super) fn task_restriction(&self) -> Option<&reqwest::header::HeaderValue> {
        self.restriction.as_ref()
    }

    pub(super) fn matches(&self, upstream: &LocalModelProxyUpstream) -> bool {
        matches!(
            upstream.api_format.as_str(),
            "openai-responses" | "openai-chat-completions" | "anthropic-messages"
        ) && upstream.resolved_request_url() == self.request_url
    }

    pub(super) fn is_execution(&self) -> bool {
        self.execution.is_some() || self.restriction.is_some()
    }

    pub(super) fn same_connection(&self, other: &Self) -> bool {
        self.user_id == other.user_id
            && self.backend_url == other.backend_url
            && self.request_url == other.request_url
            && self.execution == other.execution
            && self.restriction == other.restriction
            && Arc::ptr_eq(&self.snapshot, &other.snapshot)
    }

    /// Reuse only a backend-verified connection with the same live token. Rotation
    /// still requires a new owner check, including between setup and first use.
    pub async fn verify(&self, verified: Option<&ConnectionConfig>) -> Result<(), HttpError> {
        if let Some(connection) = verified.filter(|c| {
            c.backend_url == self.backend_url
                && c.authenticated_user_id == Some(self.user_id)
                && self.connected_token().as_ref() == Some(&c.auth_token)
        }) {
            *self.owner_check.0.lock().map_err(|_| unavailable())? = Some(Arc::new(OwnerCheck {
                digest: self.owner_digest(&connection.auth_token),
                owner: ready(Some(self.user_id)).boxed().shared(),
            }));
            return Ok(());
        }
        let client = super::upstream_transport::proxy_client_without_redirects(None)?;
        self.current_token(&client).await.map(|_| ())
    }

    // A vision request can use a different protocol from its primary model.
    // Derive the sole accepted sibling from the already verified gateway URL.
    pub(super) fn permits_vision(&self, url: &str) -> bool {
        let Some(base) = ["/responses", "/chat/completions", "/messages"]
            .into_iter()
            .find_map(|suffix| self.request_url.strip_suffix(suffix))
        else {
            return false;
        };
        base.ends_with("/api/runtime-work/llm-responses-proxy")
            && url.strip_suffix("/responses") == Some(base)
    }

    pub(super) async fn authenticate(
        &self,
        client: &reqwest::Client,
        request: &mut reqwest::Request,
    ) -> Result<(), HttpError> {
        use reqwest::header::{HeaderValue, AUTHORIZATION};
        use wegent_protocol::collaboration::TASK_RESTRICTION_HEADER;
        let url = request.url().as_str();
        if url != self.request_url && !self.permits_vision(url) {
            return Err(unavailable());
        }
        let mut bearer =
            HeaderValue::from_str(&format!("Bearer {}", self.current_token(client).await?))
                .map_err(|_| unavailable())?;
        bearer.set_sensitive(true);
        let headers = request.headers_mut();
        headers.insert(AUTHORIZATION, bearer);
        headers.remove("x-api-key");
        headers.remove(TASK_RESTRICTION_HEADER);
        if let Some(scope) = self.task_restriction() {
            headers.insert(TASK_RESTRICTION_HEADER, scope.clone());
        }
        Ok(())
    }

    pub(super) async fn current_token(
        &self,
        client: &reqwest::Client,
    ) -> Result<String, HttpError> {
        let token = self.connected_token().ok_or_else(unavailable)?;
        let digest = self.owner_digest(&token);
        // Share a single in-flight check, including failure, across concurrent
        // image and text requests. A later request may retry a failed check.
        let check = {
            let mut slot = self.owner_check.0.lock().map_err(|_| unavailable())?;
            if slot.as_ref().is_none_or(|entry| entry.digest != digest) {
                let request = client
                    .get(&self.owner_url)
                    .bearer_auth(&token)
                    .timeout(Duration::from_secs(5));
                // The connection owns the bounded lookup. Cancelling the first
                // waiting task cannot restart the request or reset its timeout.
                let owner = tokio::spawn(async move {
                    request
                        .send()
                        .await
                        .ok()?
                        .error_for_status()
                        .ok()?
                        .json::<serde_json::Value>()
                        .await
                        .ok()?["id"]
                        .as_i64()
                })
                .map(|result| result.ok().flatten())
                .boxed()
                .shared();
                *slot = Some(Arc::new(OwnerCheck { digest, owner }));
            }
            slot.clone().ok_or_else(unavailable)?
        };
        if check.owner.clone().await != Some(self.user_id) {
            let mut slot = self.owner_check.0.lock().map_err(|_| unavailable())?;
            if slot
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &check))
            {
                *slot = None;
            }
            return Err(unavailable());
        }
        if self.connected_token().as_deref() != Some(token.as_str()) {
            return Err(unavailable());
        }
        Ok(match &self.execution {
            Some(binding) => format!("{binding}~{token}"),
            None => token,
        })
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
    async fn execution_constraints_follow_key_rotation_and_isolate_concurrent_routes() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/owner", get(|| async { Json(json!({"id":7})) }))
            .route(
                "/responses",
                post(|headers: HeaderMap| async move {
                    match headers["authorization"].to_str().unwrap() {
                        "Bearer wec1.first~wg-rotated"
                            if !headers.contains_key(
                                wegent_protocol::collaboration::TASK_RESTRICTION_HEADER,
                            ) =>
                        {
                            StatusCode::OK
                        }
                        "Bearer wg-rotated"
                            if headers
                                .get(wegent_protocol::collaboration::TASK_RESTRICTION_HEADER)
                                .is_some_and(|v| v == "wec1.first~task") =>
                        {
                            StatusCode::OK
                        }
                        _ => StatusCode::FORBIDDEN,
                    }
                }),
            );
        let serving = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let snapshot = Arc::new(Mutex::new(Some(ConnectionConfig {
            authenticated_user_id: Some(7),
            backend_url: backend.clone(),
            auth_token: "wg-original".to_string(),
            ..Default::default()
        })));
        let personal = GatewayCredentials::new(
            snapshot.clone(),
            backend.clone(),
            format!("{backend}/responses"),
            format!("{backend}/owner"),
            7,
        );
        let project = personal.clone().bind_execution("wec1.first");
        project.verify(None).await.unwrap();
        let upstream = super::super::upstream_from_model_config(&json!({
            "base_url":backend,"api_key":"wec1.first","request_url":format!("{backend}/responses"),
        }))
        .unwrap()
        .unwrap();
        let register = |cred| {
            super::super::register_codex_route(
                "project-isolation",
                upstream.clone(),
                None,
                Some(cred),
            )
        };
        let first = register(project);
        let second = register(personal.clone().bind_execution("wec1.second"));
        let ordinary = register(personal.clone());
        let manual = register(
            personal
                .clone()
                .restrict_to_task("wec1.first", "task")
                .unwrap(),
        );
        super::super::bind_thread(&second, "project-auto-thread").unwrap();
        assert!(super::super::bind_prediction_thread(
            &manual,
            "project-auto-thread",
            "project-suggestion"
        )
        .is_err());
        assert_ne!(manual, ordinary);
        assert_ne!(manual, first);
        assert_ne!(first, second);
        assert_ne!(second, ordinary);
        snapshot.lock().unwrap().as_mut().unwrap().auth_token = "wg-rotated".into();
        let response = super::super::handlers::handle_for_token(
            first.clone(),
            HeaderMap::new(),
            Bytes::from_static(br#"{"model":"m","input":"hi","stream":false}"#),
            None,
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let reply = super::super::handlers::handle_for_token(
            manual.clone(),
            HeaderMap::new(),
            Bytes::from_static(br#"{"model":"m","input":"reply","stream":false}"#),
            None,
        )
        .await
        .unwrap();
        assert_eq!(reply.status(), StatusCode::OK);
        for id in [&first, &second, &ordinary, &manual] {
            super::super::unregister(id);
        }
        {
            let registry = super::super::registry().lock().unwrap();
            assert!(!registry.routes.contains_key(&first));
            assert!(!registry.routes.contains_key(&second));
            assert!(!registry.routes.contains_key(&manual));
            assert!(registry.routes.contains_key(&ordinary));
        }
        let last = register(personal.clone().bind_execution("wec1.final"));
        {
            use super::super::{prune_registry, registry, Instant, REGISTRY_IDLE_TTL};
            let mut entries = registry().lock().unwrap();
            entries.release(&last, Instant::now() - REGISTRY_IDLE_TTL);
            prune_registry(&mut entries);
            assert!(!entries.routes.contains_key(&last));
            assert!(!entries.reserved(&last));
            assert!(!entries.tokens_by_scope.contains_key("project-isolation"));
        }
        let resumed = register(personal);
        assert_ne!(resumed, last);
        super::super::bind_thread(&resumed, "restored-personal-thread").unwrap();
        let identity = super::super::request_thread_identity(
            br#"{"client_metadata":{"thread_id":"restored-personal-thread"}}"#,
        );
        assert_eq!(
            super::super::handlers::token_route_token(last, identity.as_ref())
                .unwrap_err()
                .status,
            StatusCode::NOT_FOUND,
        );
        super::super::unregister(&resumed);
        serving.abort();
    }

    #[tokio::test]
    async fn active_route_uses_rotated_gateway_token_but_never_switches_accounts() {
        let path = "/api/runtime-work/llm-responses-proxy/responses";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_url = format!("http://{}", listener.local_addr().unwrap());
        let accepted = Arc::new(AtomicUsize::new(0));
        let gateway_calls = Arc::clone(&accepted);
        let owner_reads = Arc::new(AtomicUsize::new(0));
        let reads = owner_reads.clone();
        let checking = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let started = checking.clone();
        let released = release.clone();
        let gateway = Router::new()
            .route(
                "/api/devices/runtime-owner",
                get(move || async move {
                    let attempt = reads.fetch_add(1, Ordering::SeqCst);
                    if attempt == 0 {
                        started.notify_one();
                        released.notified().await;
                    }
                    Json(json!({"id": if attempt==0 {8} else {7}}))
                }),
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
        let cache = GatewayOwnerCache::default();
        let for_task = || {
            GatewayCredentials::new(
                Arc::clone(&snapshot),
                backend_url.clone(),
                request_url.clone(),
                owner_url.clone(),
                7,
            )
            .with_owner_cache(cache.clone())
        };
        let credentials = for_task();
        let second_task = for_task().bind_execution("wec1.second");
        let third_task = for_task().restrict_to_task("wec1.third", "third").unwrap();
        let verified = snapshot.lock().unwrap().clone();
        credentials.verify(verified.as_ref()).await.unwrap();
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
        assert_eq!(owner_reads.load(Ordering::SeqCst), 0);
        snapshot.lock().unwrap().as_mut().unwrap().auth_token = "wg-after-rotation".to_owned();
        // The initiating task is cancelled after the server sees the lookup.
        // Two independent tasks must share the same denial and deadline.
        let (_, second, third) = tokio::join!(
            biased;
            async {
                tokio::select! {
                    _ = checking.notified() => release.notify_one(),
                    _ = credentials.verify(verified.as_ref()) => panic!("expected pending verification"),
                }
            },
            second_task.verify(verified.as_ref()),
            third_task.verify(verified.as_ref()),
        );
        assert!(second.is_err() && third.is_err());
        assert_eq!(owner_reads.load(Ordering::SeqCst), 1);
        tokio::try_join!(
            credentials.verify(verified.as_ref()),
            second_task.verify(verified.as_ref()),
            third_task.verify(verified.as_ref()),
        )
        .unwrap();
        assert_eq!(owner_reads.load(Ordering::SeqCst), 2);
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
