// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{io, net::Ipv4Addr};

use axum::{
    extract::{FromRequest, Request, State},
    response::IntoResponse,
    Router,
};
use hyper::server::conn::http1;
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use tokio::{
    net::TcpListener,
    task::{JoinHandle, JoinSet},
};
use uuid::Uuid;

use super::{handlers::forward_harness_messages, *};

const MAX_TURN_CONNECTIONS: usize = 8;
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const BODY_TIMEOUT: Duration = Duration::from_secs(15);

/// Private HTTP endpoint for one Claude turn. The capability URL and the
/// upstream registration exist only for the lifetime of this handle.
pub struct HarnessTurnListener {
    base_url: String,
    driver: JoinHandle<()>,
}

impl HarnessTurnListener {
    pub fn bind(mut upstream: LocalModelProxyUpstream) -> io::Result<Self> {
        let runtime = tokio::runtime::Handle::try_current().map_err(io::Error::other)?;
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let address = listener.local_addr()?;
        let listener = TcpListener::from_std(listener)?;
        let prefix = format!("/v1/harness-router/task-{}", Uuid::new_v4().simple());
        upstream.api_format = canonical_upstream_api_format(&upstream.api_format);
        apply_wework_headers(&mut upstream.default_headers);
        let router = Router::new()
            .route(
                &format!("{prefix}/v1/messages"),
                post(serve).layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES)),
            )
            .with_state(upstream);
        let driver = runtime.spawn(run(listener, router));
        Ok(Self {
            base_url: format!("http://{address}{prefix}"),
            driver,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }
}

impl Drop for HarnessTurnListener {
    fn drop(&mut self) {
        self.driver.abort();
    }
}

async fn serve(State(upstream): State<LocalModelProxyUpstream>, request: Request) -> Response {
    let headers = request.headers().clone();
    let body = match tokio::time::timeout(BODY_TIMEOUT, Bytes::from_request(request, &())).await {
        Ok(Ok(body)) => body,
        Ok(Err(rejection)) => return rejection.into_response(),
        Err(_) => {
            return (StatusCode::REQUEST_TIMEOUT, [(header::CONNECTION, "close")]).into_response();
        }
    };
    forward_harness_messages(&upstream, headers, body)
        .await
        .into_response()
}

async fn run(listener: TcpListener, router: Router) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = connections.join_next(), if !connections.is_empty() => {}
            incoming = listener.accept(), if connections.len() < MAX_TURN_CONNECTIONS => {
                let Ok((stream, _)) = incoming else { return };
                let service = TowerToHyperService::new(router.clone());
                connections.spawn(async move {
                    let _ = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(HEADER_TIMEOUT)
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        }
    }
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
    async fn turn_listener_routes_only_its_capability_and_cancels_open_streams() {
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

        let proxy = HarnessTurnListener::bind(LocalModelProxyUpstream {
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
        // The general Executor router must not resolve a dedicated turn's token.
        let path = reqwest::Url::parse(&endpoint).unwrap().path().to_owned();
        let shared_response = tower::ServiceExt::oneshot(
            Router::new().route(HARNESS_MESSAGES_ROUTE, harness_messages_route::<()>()),
            axum::http::Request::post(path)
                .body(Body::from(payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(shared_response.status(), StatusCode::NOT_FOUND);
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
        let mut rejected = Vec::new();
        timeout(
            BODY_TIMEOUT + Duration::from_secs(3),
            slow_body.read_to_end(&mut rejected),
        )
        .await
        .expect("the partial request body must be timed out and the socket closed")
        .unwrap();
        assert!(rejected.starts_with(b"HTTP/1.1 408"));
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
        assert!(client.post(&endpoint).json(&payload).send().await.is_err());
        fixture_task.abort();
    }
}
