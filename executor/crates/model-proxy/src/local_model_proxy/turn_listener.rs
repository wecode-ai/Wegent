// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{io, net::Ipv4Addr, sync::Arc};

use axum::{
    extract::{FromRequest, Request},
    response::IntoResponse,
    routing::get,
    Router,
};
use hyper::server::conn::http1;
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use tokio::{
    net::TcpListener,
    sync::{watch, Semaphore},
    task::{JoinHandle, JoinSet},
};
use uuid::Uuid;
use wegent_execution_contracts::harness_model_route;

use super::{
    handlers::{forward_harness_chat, forward_harness_messages, registered_harness_upstream},
    *,
};

mod gemini;

const MAX_HTTP_CONNECTIONS: usize = 64;
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_TURN_REQUESTS: usize = 8;
const BODY_TIMEOUT: Duration = Duration::from_secs(15);

type BoundListener = (String, JoinHandle<()>);

pub fn shared_model_proxy_url() -> io::Result<String> {
    static LISTENER: Mutex<Option<BoundListener>> = Mutex::new(None);
    let mut active = LISTENER.lock().expect("model proxy listener lock");
    if let Some((url, _)) = active.as_ref().filter(|(_, task)| !task.is_finished()) {
        return Ok(url.clone());
    }
    let runtime = tokio::runtime::Handle::try_current().map_err(io::Error::other)?;
    let _entered = runtime.enter();
    let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let address = listener.local_addr()?;
    let listener = TcpListener::from_std(listener)?;
    let url = format!("http://{address}");
    let task = runtime.spawn(run(listener, model_proxy_router()));
    log_executor_event("model proxy listening", &[("address", address.to_string())]);
    *active = Some((url.clone(), task));
    Ok(url)
}

async fn run(listener: TcpListener, router: Router) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = connections.join_next(), if !connections.is_empty() => {}
            incoming = listener.accept(), if connections.len() < MAX_HTTP_CONNECTIONS => {
                let stream = match incoming {
                    Ok((stream, _)) => stream,
                    Err(error) => {
                        // Keep the port and active streams through transient accept failures.
                        log_executor_event("model proxy accept failed", &[("error", error.to_string())]);
                        tokio::time::sleep(Duration::from_secs(1)).await;
                        continue;
                    }
                };
                let service = TowerToHyperService::new(router.clone());
                connections.spawn(async move {
                    let _ = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(HEADER_TIMEOUT)
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades()
                        .await;
                });
            }
        }
    }
}

pub fn model_proxy_router() -> Router {
    Router::new()
        .route(
            crate::codex_model_catalog::ROUTE,
            get(crate::codex_model_catalog::handle),
        )
        .route(ROUTE, route())
        .route(TOKEN_ROUTE, token_route())
        .route(OFFICIAL_HTTP_ROUTE, official_http_route())
        .route(
            HARNESS_MESSAGES_ROUTE,
            post(serve_messages).layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES)),
        )
        .route(
            "/v1/harness-router/{token}/v1/chat/completions",
            post(serve_chat).layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES)),
        )
        .route(
            "/v1/harness-router/{token}/v1beta/models/{operation}",
            post(serve_gemini).layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES)),
        )
}

enum Wire {
    Messages,
    Chat,
    Gemini(gemini::Operation),
}

#[derive(Clone)]
enum Target {
    Messages(Arc<LocalModelProxyUpstream>, reqwest::Client),
    Chat(Arc<LocalModelProxyUpstream>, reqwest::Client),
    Gemini(gemini::Client),
}

#[derive(Clone)]
struct Turn {
    target: Target,
    closed: watch::Receiver<()>,
    capacity: Arc<Semaphore>,
}

fn turns() -> &'static Mutex<HashMap<String, Turn>> {
    static TURNS: OnceLock<Mutex<HashMap<String, Turn>>> = OnceLock::new();
    TURNS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Capability for one turn on the shared model-only listener.
pub struct HarnessTurnRoute {
    base_url: String,
    token: String,
    _close: watch::Sender<()>,
}

impl HarnessTurnRoute {
    pub fn messages(upstream: LocalModelProxyUpstream) -> io::Result<Self> {
        let client = super::upstream_transport::proxy_client(upstream.proxy_url.as_deref())
            .map_err(|_| io::Error::other("Invalid outbound model proxy"))?;
        Self::register(Target::Messages(Self::prepare(upstream), client))
    }

    pub fn chat(upstream: LocalModelProxyUpstream) -> io::Result<Self> {
        if upstream.api_format != "openai-chat-completions" {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Chat Completions interface required",
            ));
        }
        let client = Self::client(upstream.proxy_url.as_deref())?;
        Self::register(Target::Chat(Self::prepare(upstream), client))
    }

    fn prepare(mut upstream: LocalModelProxyUpstream) -> Arc<LocalModelProxyUpstream> {
        upstream.api_format = canonical_upstream_api_format(&upstream.api_format);
        apply_wework_headers(&mut upstream.default_headers);
        Arc::new(upstream)
    }

    fn client(proxy_url: Option<&str>) -> io::Result<reqwest::Client> {
        super::upstream_transport::proxy_client_builder(proxy_url)
            .map_err(|_| io::Error::other("Invalid outbound model proxy"))?
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(
                LOCAL_MODEL_PROXY_REQUEST_TIMEOUT_SECONDS,
            ))
            .build()
            .map_err(io::Error::other)
    }

    fn register(target: Target) -> io::Result<Self> {
        let origin = shared_model_proxy_url()?;
        let token = format!(
            "{}{}",
            harness_model_route::TURN_TOKEN_PREFIX,
            Uuid::new_v4().simple()
        );
        let (close, closed) = watch::channel(());
        turns().lock().expect("model turn registry lock").insert(
            token.clone(),
            Turn {
                target,
                closed,
                capacity: Arc::new(Semaphore::new(MAX_TURN_REQUESTS)),
            },
        );
        Ok(Self {
            base_url: format!("{origin}{}{token}", harness_model_route::BASE_PATH),
            token,
            _close: close,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }
}

impl Drop for HarnessTurnRoute {
    fn drop(&mut self) {
        turns()
            .lock()
            .expect("model turn registry lock")
            .remove(&self.token);
    }
}

async fn serve_messages(Path(token): Path<String>, request: Request) -> Response {
    serve(token, Wire::Messages, request).await
}

async fn serve_chat(Path(token): Path<String>, request: Request) -> Response {
    serve(token, Wire::Chat, request).await
}

async fn serve_gemini(
    Path((token, operation)): Path<(String, String)>,
    request: Request,
) -> Response {
    let Some(operation) = gemini::Operation::parse(&operation) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    serve(token, Wire::Gemini(operation), request).await
}

async fn serve(token: String, wire: Wire, request: Request) -> Response {
    let turn = turns()
        .lock()
        .expect("model turn registry lock")
        .get(&token)
        .cloned();
    match turn {
        Some(turn) => serve_turn(turn, wire, request).await,
        None if matches!(wire, Wire::Messages) => match registered_harness_upstream(&token) {
            Ok(upstream) => match request_bytes(request).await {
                Ok((headers, body)) => forward_harness_messages(&upstream, None, headers, body)
                    .await
                    .into_response(),
                Err(rejection) => *rejection,
            },
            Err(error) => error.into_response(),
        },
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn request_bytes(request: Request) -> Result<(HeaderMap, Bytes), Box<Response>> {
    let headers = request.headers().clone();
    match tokio::time::timeout(BODY_TIMEOUT, Bytes::from_request(request, &())).await {
        Ok(Ok(body)) => Ok((headers, body)),
        Ok(Err(rejection)) => Err(Box::new(rejection.into_response())),
        Err(_) => Err(Box::new(
            (StatusCode::REQUEST_TIMEOUT, [(header::CONNECTION, "close")]).into_response(),
        )),
    }
}

async fn serve_turn(mut turn: Turn, wire: Wire, request: Request) -> Response {
    if !matches!(
        (&turn.target, &wire),
        (Target::Messages(..), Wire::Messages)
            | (Target::Chat(..), Wire::Chat)
            | (Target::Gemini(_), Wire::Gemini(_))
    ) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(permit) = Arc::clone(&turn.capacity).try_acquire_owned() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let response = tokio::select! {
        biased;
        _ = turn.closed.changed() => return StatusCode::GONE.into_response(),
        response = async {
            let (headers, body) = match request_bytes(request).await {
                Ok(request) => request,
                Err(rejection) => return *rejection,
            };
            match (&turn.target, wire) {
                (Target::Chat(upstream, client), Wire::Chat) => forward_harness_chat(client, upstream, headers, body).await.into_response(),
                (Target::Messages(upstream, client), Wire::Messages) => forward_harness_messages(upstream, Some(client), headers, body).await.into_response(),
                (Target::Gemini(client), Wire::Gemini(op)) => client.forward(op, body).await,
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        } => response,
    };
    let (parts, body) = response.into_parts();
    let stream = body
        .into_data_stream()
        .take_until(async move {
            let _ = turn.closed.changed().await;
        })
        .map(move |chunk| {
            let _permit = &permit;
            chunk
        });
    Response::from_parts(parts, Body::from_stream(stream))
}

#[cfg(test)]
mod tests {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpStream,
        time::timeout,
    };

    use super::*;

    #[tokio::test]
    async fn shared_listener_preserves_protocol_and_turn_boundaries() {
        verify_concurrent_protocols().await;
        verify_request_timeout_and_stream_cancellation().await;
        gemini::verify_gemini_route().await;
    }

    async fn verify_concurrent_protocols() {
        let fixture = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let upstream_origin = format!("http://{}", fixture.local_addr().unwrap());
        let service = Router::new().route(
            "/v1/{protocol}",
            post(
                |Path(protocol): Path<String>, headers: HeaderMap, body: Bytes| async move {
                    let payload: Value = serde_json::from_slice(&body).unwrap();
                    let credential = format!("{protocol}-secret");
                    assert_eq!(
                        headers[header::AUTHORIZATION],
                        format!("Bearer {credential}")
                    );
                    assert_eq!(payload["model"], format!("{protocol}-model"));
                    match protocol.as_str() {
                        "messages" => axum::Json(json!({"type":"message","content":[]})),
                        "chat" => axum::Json(json!({"object":"chat.completion","choices":[]})),
                        "responses" => axum::Json(json!({"object":"response","output":[]})),
                        _ => panic!("unexpected fixture protocol"),
                    }
                },
            ),
        );
        let fixture_task =
            tokio::spawn(async move { axum::serve(fixture, service).await.unwrap() });
        let upstream = |protocol: &str, api_format: &str| {
            upstream_from_model_config(&json!({
                "base_url":upstream_origin,
                "request_url":format!("{upstream_origin}/v1/{protocol}"),
                "upstream_api_format":api_format,
                "model_id":format!("{protocol}-model"),
                "api_key":format!("{protocol}-secret"),
            }))
            .unwrap()
            .unwrap()
        };
        let messages =
            HarnessTurnRoute::messages(upstream("messages", "anthropic-messages")).unwrap();
        let chat = HarnessTurnRoute::chat(upstream("chat", "openai-chat-completions")).unwrap();
        let responses = register_codex_route(
            "shared-listener-responses-test",
            upstream("responses", "openai-responses"),
            None,
            None,
        );
        let origin = shared_model_proxy_url().unwrap();
        for url in [messages.base_url(), chat.base_url()] {
            assert_eq!(
                reqwest::Url::parse(url)
                    .unwrap()
                    .origin()
                    .ascii_serialization(),
                origin
            );
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let results = tokio::join!(
            client
                .post(format!("{}/v1/messages", messages.base_url()))
                .json(&json!({"model":"messages-input","max_tokens":64,"messages":[]}))
                .send(),
            client
                .post(format!("{}/v1/chat/completions", chat.base_url()))
                .json(&json!({"model":"chat-input","messages":[]}))
                .send(),
            client
                .post(format!("{origin}/v1/codex-router/{responses}/responses"))
                .json(&json!({"model":"responses-input","input":"hello","stream":false}))
                .send(),
        );
        for response in [results.0, results.1, results.2] {
            let response = response.unwrap();
            let status = response.status();
            assert_eq!(status, StatusCode::OK, "{}", response.text().await.unwrap());
        }
        let wrong_wire = client
            .post(format!("{}/v1/messages", chat.base_url()))
            .json(&json!({"model":"wrong-interface","messages":[]}))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong_wire.status(), StatusCode::NOT_FOUND);
        unregister(&responses);
        fixture_task.abort();
    }

    async fn verify_request_timeout_and_stream_cancellation() {
        let fixture = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let upstream_url = format!("http://{}/v1/messages", fixture.local_addr().unwrap());
        let count = Arc::new(AtomicUsize::new(0));
        let fixture_router = Router::new().route(
            "/v1/messages",
            post({
                let count = Arc::clone(&count);
                move |body: Bytes| {
                    let count = Arc::clone(&count);
                    async move {
                        count.fetch_add(1, Ordering::SeqCst);
                        let request: Value = serde_json::from_slice(&body).unwrap();
                        assert_eq!(request["model"], "assigned-model");
                        let stream = futures_util::stream::once(async {
                            Ok::<_, io::Error>("event: ping\ndata: {\"type\":\"ping\"}\n\n")
                        })
                        .chain(futures_util::stream::pending());
                        Response::builder()
                            .header(header::CONTENT_TYPE, "text/event-stream")
                            .body(Body::from_stream(stream))
                            .unwrap()
                    }
                }
            }),
        );
        let fixture_task =
            tokio::spawn(async move { axum::serve(fixture, fixture_router).await.unwrap() });

        let proxy = HarnessTurnRoute::messages(LocalModelProxyUpstream {
            base_url: upstream_url.clone(),
            request_url: Some(upstream_url),
            api_format: "anthropic-messages".to_owned(),
            convert_custom_tools: false,
            native_tool_search: false,
            native_namespace_tools: false,
            api_key: "fixture-secret".to_owned(),
            default_headers: Vec::new(),
            proxy_url: None,
            model_id: Some("assigned-model".to_owned()),
            routing_model_id: None,
            codex_request_mode: Default::default(),
            max_output_tokens: None,
            model_context_window: None,
        })
        .unwrap();
        let origin = reqwest::Url::parse(proxy.base_url())
            .unwrap()
            .origin()
            .ascii_serialization();
        let endpoint = format!("{}/v1/messages", proxy.base_url());
        let payload = json!({
            "model": "unassigned-model",
            "messages": [{"role": "user", "content": "test"}],
            "max_tokens": 32,
            "stream": true
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();

        for path in [
            "/",
            "/v1/harness-router/wrong-token/v1/messages",
            "/v1/messages",
        ] {
            let response = client
                .post(format!("{origin}{path}"))
                .json(&payload)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        }
        let shared = shared_model_proxy_url().unwrap();
        assert_eq!(shared, origin);
        assert_eq!(
            client
                .get(format!("{shared}/health"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND,
            "The model endpoint must not expose Executor operations"
        );
        let response = client.get(&endpoint).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(count.load(Ordering::SeqCst), 0);

        let endpoint_url = reqwest::Url::parse(&endpoint).unwrap();
        let mut slow_body = TcpStream::connect((Ipv4Addr::LOCALHOST, endpoint_url.port().unwrap()))
            .await
            .unwrap();
        slow_body
            .write_all(
                format!(
                    "POST {} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n{{",
                    endpoint_url.path()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut rejected = [0; 12];
        timeout(
            BODY_TIMEOUT + Duration::from_secs(3),
            slow_body.read_exact(&mut rejected),
        )
        .await
        .expect("the partial request body must be timed out")
        .unwrap();
        assert_eq!(&rejected, b"HTTP/1.1 408");
        assert_eq!(count.load(Ordering::SeqCst), 0);

        let mut response = client.post(&endpoint).json(&payload).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            String::from_utf8_lossy(&response.chunk().await.unwrap().unwrap()).contains("ping")
        );
        assert_eq!(count.load(Ordering::SeqCst), 1);

        drop(proxy);
        let end = timeout(Duration::from_secs(1), response.chunk())
            .await
            .expect("dropping the turn must close the active response");
        assert!(end.is_err() || end.unwrap().is_none());
        assert_eq!(
            client
                .post(&endpoint)
                .json(&payload)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        fixture_task.abort();
    }
}
