// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Real HTTP gateway, JWT, MySQL Model lookup and LLM streaming regression.
//! Only the external model service is simulated. Socket barriers establish both
//! slow cases before virtual time advances against the production timeout policy.

use anyhow::{Context as _, Result};
use brz_mysql::MysqlService;
use brz_redis::Redis as _;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt as _, AsyncWriteExt as _},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::Instant,
};
use wegent_backend_rs::{
    Application, Gateway, HybridConfig, OriginService, RouteTable, auth::AppAuthenticator, bind,
    build_app_state, config::AuthConfig, http_server::ServerConfig, llm_proxy::LlmProxyCredentials,
    serve,
};

const PATH: &str = "/api/runtime-work/llm-responses-proxy/responses";
const MODEL_DELAY: Duration = Duration::from_secs(121);
const TEST_BUDGET: Duration = Duration::from_secs(160);
const JWT_KEY: &str = "llm-proxy-e2e-signing-key";
const PROVIDER_KEY: &str = "llm-proxy-e2e-provider-key";
pub(super) const FIRST_EVENT: &[u8] =
    b"event: response.output_text.delta\ndata: {\"delta\":\"first\"}\n\n";
pub(super) const LAST_EVENT: &[u8] =
    b"event: response.completed\ndata: {\"status\":\"completed\"}\n\n";

/// Seeds actual authentication rows and two user-owned Model CRDs.
pub(super) async fn seed_models(mysql: &MysqlService, provider_url: &str) {
    for sql in [
        "CREATE TABLE users (
            id INT PRIMARY KEY, user_name VARCHAR(100), password_hash VARCHAR(100) DEFAULT '',
            email VARCHAR(100), git_info JSON, is_active TINYINT DEFAULT 1,
            role VARCHAR(20) DEFAULT 'user', auth_source VARCHAR(20) DEFAULT 'password',
            preferences TEXT, created_at DATETIME, updated_at DATETIME)",
        "INSERT INTO users (id,user_name,git_info,preferences,created_at,updated_at)
            VALUES (7,'llm-proxy-e2e',JSON_OBJECT(),'{}',NOW(),NOW())",
        "CREATE TABLE kinds (
            id BIGINT PRIMARY KEY, user_id INT, kind VARCHAR(20), name VARCHAR(100),
            namespace VARCHAR(100), json JSON, is_active TINYINT DEFAULT 1,
            created_at DATETIME DEFAULT '2026-01-01', updated_at DATETIME DEFAULT '2026-01-01')",
    ] {
        mysql.execute(sql, ()).await.unwrap();
    }
    for (id, mode) in [(1, "headers"), (2, "stream")] {
        let model = json!({"spec": {"protocol": "openai-responses", "apiFormat": "responses",
            "modelConfig": {"env": {"model_id": "provider-model", "api_key": PROVIDER_KEY,
                "base_url": format!("{provider_url}/v1/{mode}")}}}});
        mysql
            .execute(
                "INSERT INTO kinds (id,user_id,kind,name,namespace,json)
                VALUES (?,7,'Model',?,'default',CAST(? AS JSON))",
                (id, format!("slow-{mode}"), model.to_string()),
            )
            .await
            .unwrap();
    }
}

pub(super) struct HttpApp {
    pub(super) url: String,
    stops: [oneshot::Sender<()>; 2],
    tasks: [JoinHandle<()>; 2],
}

impl HttpApp {
    /// Builds the real application and routes through the registered router.
    async fn start(mysql: MysqlService) -> Self {
        Self::start_with(mysql, None, Duration::from_secs(600)).await
    }

    /// Allows scheduling fault injection around the real stored-key resolver.
    /// A larger observer budget isolates the handler's deadline from server hygiene.
    pub(super) async fn start_with(
        mysql: MysqlService,
        credentials: Option<Arc<dyn LlmProxyCredentials>>,
        origin_budget: Duration,
    ) -> Self {
        let mut state = build_app_state().await.unwrap();
        state.mysql = mysql;
        if let Some(credentials) = credentials {
            state.llm_proxy_credentials = credentials;
        }
        state.auth = AuthConfig {
            jwt_key: JWT_KEY.into(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".into(),
        };
        let redis = state.redis.as_ref().expect("real Redis is required");
        let probe: i64 = redis
            .eval("return 1", ["llm-proxy-e2e"], ["1"])
            .await
            .unwrap();
        assert_eq!(probe, 1);
        let state = Arc::new(state);
        let application = Application::build(Arc::clone(&state)).await.unwrap();
        // The ordinary E2E uses the production 600s origin budget. Deadline
        // contract cases give the observer extra time to see the handler's error.
        let routes = Arc::new(application.routes);
        let server = wegent_backend_rs::http_server::Server::bind_with_authenticator_and_config(
            "127.0.0.1:0".parse().unwrap(),
            Arc::clone(&routes),
            AppAuthenticator::new(state.authentication_services()),
            ServerConfig {
                request_timeout: origin_budget,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let origin = format!("http://{}", server.local_addr().unwrap())
            .parse()
            .unwrap();
        let config = HybridConfig::new(
            "127.0.0.1:0".parse().unwrap(),
            "http://127.0.0.1:1".parse().unwrap(),
            RouteTable::from_router(routes, vec![]),
        );
        assert!(config.selects_rust(&http::Method::POST, PATH));
        // No Python stub: incorrect route selection fails at the closed origin.
        let gateway = Gateway::new(
            config.routes,
            OriginService::new(&origin).unwrap(),
            &config.python_upstream,
        )
        .unwrap();
        let listener = bind(config.listen_address).await.unwrap();
        let url = format!("http://{}{PATH}", listener.local_addr().unwrap());
        let (api_stop, api_stopped) = oneshot::channel();
        let api = tokio::spawn(async move {
            server
                .serve_until(async {
                    let _ = api_stopped.await;
                })
                .await
                .unwrap();
        });
        let (stop, stopped) = oneshot::channel();
        let gateway = tokio::spawn(async move {
            serve(
                listener,
                gateway,
                async {
                    let _ = stopped.await;
                },
                Duration::from_secs(1),
            )
            .await
            .unwrap();
        });
        Self {
            url,
            stops: [stop, api_stop],
            tasks: [gateway, api],
        }
    }

    /// Drains both real listeners before disposing of the database.
    pub(super) async fn stop(self) {
        for stop in self.stops {
            stop.send(()).unwrap();
        }
        for task in self.tasks {
            task.await.unwrap();
        }
    }
}

/// Reads and validates the model request, including DB-resolved credentials/model ID.
pub(super) async fn model_request(stream: &mut TcpStream) -> String {
    let (head, body) = read_model_post(stream).await;
    assert!(head.contains(&format!("authorization: bearer {PROVIDER_KEY}")));
    assert_eq!(body["model"], "provider-model");
    assert_eq!(body["input"], "llm-proxy-timeout-e2e");
    head.lines().next().unwrap().to_owned()
}

pub(super) async fn read_model_post(stream: &mut TcpStream) -> (String, Value) {
    let mut bytes = Vec::new();
    loop {
        let mut buffer = [0; 4096];
        let count = stream.read(&mut buffer).await.unwrap();
        assert!(count > 0, "model request ended before its body");
        bytes.extend_from_slice(&buffer[..count]);
        let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") else {
            continue;
        };
        let head = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
        let length: usize = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        if bytes.len() < end + 4 + length {
            continue;
        }
        let body = serde_json::from_slice(&bytes[end + 4..end + 4 + length]).unwrap();
        return (head, body);
    }
}

#[derive(Debug)]
struct ModelGate {
    before_headers: bool,
    release: oneshot::Sender<()>,
}

/// Holds headers or the final event until the real client reaches the time barrier.
async fn model_response(mut stream: TcpStream, ready: mpsc::UnboundedSender<ModelGate>) {
    let line = model_request(&mut stream).await;
    let before_headers = line == "post /v1/headers/responses http/1.1";
    assert!(before_headers || line == "post /v1/stream/responses http/1.1");
    let head = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        FIRST_EVENT.len() + LAST_EVENT.len()
    );
    if !before_headers {
        stream.write_all(head.as_bytes()).await.unwrap();
        stream.write_all(FIRST_EVENT).await.unwrap();
    }
    let (release, released) = oneshot::channel();
    ready
        .send(ModelGate {
            before_headers,
            release,
        })
        .unwrap();
    released
        .await
        .expect("model response released after the virtual delay");
    if before_headers {
        stream.write_all(head.as_bytes()).await.unwrap();
        stream.write_all(FIRST_EVENT).await.unwrap();
    }
    stream.write_all(LAST_EVENT).await.unwrap();
}

/// Runs both real provider sockets and exposes their scheduling barriers.
async fn start_model() -> (String, mpsc::UnboundedReceiver<ModelGate>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (ready_tx, ready) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        let mut cases = tokio::task::JoinSet::new();
        for _ in 0..2 {
            let (stream, _) = listener.accept().await.unwrap();
            cases.spawn(model_response(stream, ready_tx.clone()));
        }
        while let Some(result) = cases.join_next().await {
            result.unwrap();
        }
    });
    (url, ready, task)
}

/// Advances confirmed dependency waits, keeping real socket I/O on a resumed clock.
pub(super) async fn advance_time(duration: Duration) {
    tokio::time::pause();
    tokio::time::advance(duration).await;
    tokio::time::resume();
    tokio::task::yield_now().await;
}

struct ProxyResult {
    status: u16,
    content_type: String,
    body: Vec<u8>,
    first_event_after: Duration,
    completed_after: Duration,
}

pub(super) fn authenticated_post(
    http: &brz_http::Client,
    url: &str,
) -> Result<brz_http::RequestBuilder> {
    let token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({"sub": "llm-proxy-e2e", "exp": chrono::Utc::now().timestamp() + 300}),
        &jsonwebtoken::EncodingKey::from_secret(JWT_KEY.as_bytes()),
    )?;
    Ok(http
        .post(url)?
        .header("authorization", format!("Bearer {token}")))
}

/// Builds a real authenticated model request without setting a business deadline.
pub(super) fn proxy_builder(
    http: &brz_http::Client,
    url: &str,
    mode: &str,
) -> Result<brz_http::RequestBuilder> {
    Ok(authenticated_post(http, url)?
        .header("x-wegent-model-type", "user")
        .header("x-wegent-model-namespace", "default")
        .header("x-wegent-model-user-id", "7")
        .header("content-type", "application/json")
        .body(json!({"model": format!("slow-{mode}"), "input": "llm-proxy-timeout-e2e", "stream": true}).to_string()))
}

/// Consumes the complete SSE stream through the public HTTP gateway, without retries.
async fn proxy_request(
    http: &brz_http::Client,
    url: &str,
    mode: &str,
    mut first_event: Option<oneshot::Sender<()>>,
) -> Result<ProxyResult> {
    let start = Instant::now();
    let mut response = proxy_builder(http, url, mode)?.send().await?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .unwrap()
        .to_str()?
        .to_owned();
    let mut body = Vec::new();
    let mut first_event_after = None;
    while let Some(chunk) = response.chunk().await? {
        body.extend_from_slice(&chunk);
        if first_event_after.is_none() && body.len() >= FIRST_EVENT.len() {
            first_event_after = Some(start.elapsed());
            if let Some(first_event) = first_event.take() {
                first_event.send(()).unwrap();
            }
        }
    }
    Ok(ProxyResult {
        status,
        content_type,
        body,
        first_event_after: first_event_after.unwrap_or_else(|| start.elapsed()),
        completed_after: start.elapsed(),
    })
}

/// Waits for both authenticated model requests and an end-to-end first SSE event.
async fn model_barriers(
    ready: &mut mpsc::UnboundedReceiver<ModelGate>,
    first_event: oneshot::Receiver<()>,
) -> [ModelGate; 2] {
    let first = ready.recv().await.expect("first model request");
    let second = ready.recv().await.expect("second model request");
    assert_ne!(
        first.before_headers, second.before_headers,
        "both slow stages must be present"
    );
    first_event
        .await
        .expect("the first SSE event reached the client before advancing time");
    [first, second]
}

/// Drives the actual proxy futures while establishing and releasing virtual-time barriers.
async fn slow_requests(
    http: &brz_http::Client,
    url: &str,
    ready: &mut mpsc::UnboundedReceiver<ModelGate>,
) -> (Result<ProxyResult>, Result<ProxyResult>) {
    let deadline = Instant::now() + TEST_BUDGET;
    let (first_event, received) = oneshot::channel();
    let headers = proxy_request(http, url, "headers", None);
    let stream = proxy_request(http, url, "stream", Some(first_event));
    tokio::pin!(headers, stream);
    let gates = tokio::time::timeout_at(deadline, async {
        tokio::select! {
            result = &mut headers => panic!("headers completed before model release: {:?}", result.map(|reply| reply.status)),
            result = &mut stream => panic!("stream completed before model release: {:?}", result.map(|reply| reply.status)),
            gates = model_barriers(ready, received) => gates,
        }
    }).await.expect("real requests must reach both model barriers");
    advance_time(MODEL_DELAY).await;
    for gate in gates {
        gate.release.send(()).unwrap();
    }
    tokio::time::timeout_at(deadline, async { tokio::join!(headers, stream) })
        .await
        .expect("both proxy requests must finish within the test budget")
}

/// Proves the production route survives both former 120s read-timeout failures.
#[tokio::test]
#[ignore = "requires disposable MySQL and Redis; invoked by Backend Rust CI"]
async fn llm_proxy_slow_headers_and_streaming_http_e2e() {
    let wall_start = std::time::Instant::now();
    for variable in ["DATABASE_URL", "REDIS_URL"] {
        let url = url::Url::parse(&std::env::var(variable).expect("explicit E2E URL")).unwrap();
        assert_eq!(
            url.host_str(),
            Some("127.0.0.1"),
            "loopback fixture required"
        );
    }
    // Use one connection to catch a transaction held during provider streaming.
    // The barrier requires both requests to reach the provider concurrently.
    let database = super::fixture::Fixture::new().await;
    let (provider_url, mut ready, mut provider) = start_model().await;
    seed_models(&database.mysql, &provider_url).await;
    let app = HttpApp::start(database.mysql.clone()).await;
    let client = brz_http::Client::builder()
        .timeout(TEST_BUDGET)
        .read_timeout(TEST_BUDGET)
        .build()
        .unwrap();
    let unauthenticated = client
        .post(&app.url)
        .unwrap()
        .body(b"{}".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(unauthenticated.status().as_u16(), 401);
    let (headers, stream) = slow_requests(&client, &app.url, &mut ready).await;
    let provider_result = tokio::time::timeout(Duration::from_secs(5), &mut provider).await;
    if provider_result.is_err() {
        provider.abort();
    }
    app.stop().await;
    database.close().await;
    let headers = headers.context("delayed response headers failed").unwrap();
    let stream = stream.context("delayed stream chunk failed").unwrap();
    for (mode, result) in [("headers", &headers), ("stream", &stream)] {
        assert_eq!(
            result.status,
            200,
            "{mode}: {}",
            String::from_utf8_lossy(&result.body)
        );
        assert_eq!(result.content_type, "text/event-stream; charset=utf-8");
        assert_eq!(
            result.body,
            [FIRST_EVENT, LAST_EVENT].concat(),
            "{mode}: complete stream required"
        );
        assert!(
            result.completed_after >= MODEL_DELAY,
            "the original timeout must be exceeded"
        );
        eprintln!(
            "LLM proxy HTTP E2E: {mode}, status={}, virtual_elapsed={:?}, bytes={}",
            result.status,
            result.completed_after,
            result.body.len()
        );
    }
    assert!(headers.first_event_after >= MODEL_DELAY);
    assert!(
        stream.first_event_after < MODEL_DELAY,
        "the first SSE event must arrive before the delayed final event"
    );
    provider_result
        .expect("model provider must handle both requests")
        .unwrap();
    eprintln!(
        "LLM proxy HTTP E2E: wall_elapsed={:?}",
        wall_start.elapsed()
    );
}

/// Cloud subscriptions authenticate with a personal device key at both boundaries.
#[tokio::test]
#[ignore = "requires disposable MySQL and Redis; invoked by Backend Rust CI"]
async fn runtime_model_personal_keys_use_current_owner_and_permissions() {
    use sha2::{Digest, Sha256};

    let database = super::fixture::Fixture::new().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let provider_url = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        assert_eq!(
            model_request(&mut stream).await,
            "post /v1/headers/responses http/1.1"
        );
        let body = [FIRST_EVENT, LAST_EVENT].concat();
        let head = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(head.as_bytes()).await.unwrap();
        stream.write_all(&body).await.unwrap();
    });
    seed_models(&database.mysql, &provider_url).await;
    for sql in [
        "CREATE TABLE api_keys (id INT PRIMARY KEY, user_id INT, key_hash VARCHAR(64),
            key_prefix VARCHAR(32), name VARCHAR(100), key_type VARCHAR(20),
            description TEXT, expires_at DATETIME, last_used_at DATETIME,
            is_active TINYINT DEFAULT 1, created_at DATETIME, updated_at DATETIME)",
        "CREATE TABLE namespace (id INT PRIMARY KEY, name VARCHAR(100), is_active TINYINT DEFAULT 1)",
        "CREATE TABLE resource_members (resource_type VARCHAR(50), resource_id BIGINT,
            entity_type VARCHAR(50), entity_id VARCHAR(100), status VARCHAR(50))",
        "UPDATE kinds SET json=JSON_SET(json,'$.spec.isWeworkAvailable',CAST('true' AS JSON))
            WHERE user_id=7",
        "INSERT INTO users (id,user_name,git_info,preferences,created_at,updated_at)
            VALUES (8,'another-model-owner',JSON_OBJECT(),'{}',NOW(),NOW())",
        "INSERT INTO kinds SELECT id+10,8,kind,name,namespace,json,is_active,created_at,updated_at
            FROM kinds WHERE user_id=7",
    ] {
        database.mysql.execute(sql, ()).await.unwrap();
    }
    let key = "wg-cloud-subscription-model-test";
    let key_hash = format!("{:x}", Sha256::digest(key.as_bytes()));
    database.mysql.execute(
        "INSERT INTO api_keys (id,user_id,key_hash,name,key_type,expires_at,created_at,updated_at)
            VALUES (1,7,?,'cloud-device','personal',DATE_ADD(NOW(),INTERVAL 1 DAY),NOW(),NOW())",
        (key_hash,),
    ).await.unwrap();
    database
        .mysql
        .execute(
            "UPDATE users SET user_name='renamed-model-owner' WHERE id=7",
            (),
        )
        .await
        .unwrap();
    database
        .mysql
        .execute("UPDATE users SET user_name='llm-proxy-e2e' WHERE id=8", ())
        .await
        .unwrap();
    let app = HttpApp::start(database.mysql.clone()).await;
    let catalog_url = format!(
        "{}/api/models/unified?scope=all&include_config=false&model_category_type=llm&client_origin=wework",
        app.url.strip_suffix(PATH).unwrap()
    );
    let client = brz_http::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    let catalog = client
        .get(&catalog_url)
        .unwrap()
        .header("authorization", format!("Bearer {key}"))
        .send()
        .await
        .unwrap();
    assert_eq!(catalog.status().as_u16(), 200);
    let catalog: Value = serde_json::from_slice(&catalog.bytes().await.unwrap()).unwrap();
    let models = catalog["data"].as_array().unwrap();
    assert_eq!(models.len(), 2);
    assert!(models.iter().all(|model| model["resourceUserId"] == 7));
    assert!(!catalog.to_string().contains(PROVIDER_KEY));

    let inference_request = |owner: i32| {
        client
            .post(&app.url)
            .unwrap()
            .header("authorization", format!("Bearer {key}"))
            .header("x-wegent-model-type", "user")
            .header("x-wegent-model-namespace", "default")
            .header("x-wegent-model-user-id", owner.to_string())
            .header("content-type", "application/json")
            .body(
                json!({"model":"slow-headers","input":"llm-proxy-timeout-e2e","stream":true})
                    .to_string(),
            )
    };
    let response = inference_request(7).send().await.unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(
        response.bytes().await.unwrap().as_ref(),
        [FIRST_EVENT, LAST_EVENT].concat()
    );
    tokio::time::timeout(Duration::from_secs(2), provider)
        .await
        .expect("authorized inference must reach the provider")
        .unwrap();

    let forbidden = inference_request(8).send().await.unwrap();
    assert_eq!(forbidden.status().as_u16(), 403);

    for (label, mutation) in [
        ("revoked key", "UPDATE api_keys SET is_active=0 WHERE id=1"),
        (
            "expired key",
            "UPDATE api_keys SET is_active=1,expires_at=DATE_SUB(NOW(),INTERVAL 1 DAY) WHERE id=1",
        ),
        (
            "service key",
            "UPDATE api_keys SET expires_at=DATE_ADD(NOW(),INTERVAL 1 DAY),key_type='service' WHERE id=1",
        ),
        (
            "inactive owner",
            "UPDATE api_keys SET key_type='personal' WHERE id=1",
        ),
    ] {
        database.mysql.execute(mutation, ()).await.unwrap();
        if label == "inactive owner" {
            database
                .mysql
                .execute("UPDATE users SET is_active=0 WHERE id=7", ())
                .await
                .unwrap();
        }
        let catalog = client
            .get(&catalog_url)
            .unwrap()
            .header("authorization", format!("Bearer {key}"))
            .send()
            .await
            .unwrap();
        assert_eq!(
            catalog.status().as_u16(),
            401,
            "{label}: catalog must reject"
        );
        let inference = inference_request(7).send().await.unwrap();
        assert_eq!(
            inference.status().as_u16(),
            401,
            "{label}: inference must reject"
        );
    }
    app.stop().await;
    database.close().await;
}

/// Verify the wire body at the real gateway's provider boundary after CRD routing.
#[tokio::test]
#[ignore = "requires disposable MySQL and Redis; invoked by Backend Rust CI"]
async fn responses_passthrough_preserves_wire_body_after_model_routing() {
    const REQUEST: &str = r#"{ "model" : "slow-headers", "extension":1.0000,
        "tools":[{"type":"custom","name":"exec","description":"client contract"}],
        "input":[{"type":"function_call_output","call_id":"x","output":"a"},
                 {"type":"function_call_output","call_id":"x","output":"b"}] }"#;
    let database = super::fixture::Fixture::new().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    seed_models(
        &database.mysql,
        &format!("http://{}", listener.local_addr().unwrap()),
    )
    .await;
    let app = HttpApp::start(database.mysql.clone()).await;
    let provider = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let expected = REQUEST.replace("slow-headers", "provider-model");
        let mut wire = Vec::new();
        let mut buffer = [0; 4096];
        loop {
            let count = stream.read(&mut buffer).await.unwrap();
            assert_ne!(count, 0);
            wire.extend_from_slice(&buffer[..count]);
            if let Some(end) = wire.windows(4).position(|part| part == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&wire[..end]).to_lowercase();
                let length: usize = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .unwrap()
                    .trim()
                    .parse()
                    .unwrap();
                if wire.len() >= end + 4 + length {
                    assert_eq!(&wire[end + 4..end + 4 + length], expected.as_bytes());
                    stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}",
                        )
                        .await
                        .unwrap();
                    break;
                }
            }
        }
    });
    let http = brz_http::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    let response = proxy_builder(&http, &app.url, "headers")
        .unwrap()
        .header("x-wegent-request-mode", "passthrough")
        .body(REQUEST.to_owned())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    provider.await.unwrap();
    app.stop().await;
    database.close().await;
}

#[tokio::test]
#[ignore = "requires disposable MySQL and Redis; invoked by Backend Rust CI"]
async fn group_inference_credential_selects_only_its_assigned_model() {
    let database = super::fixture::Fixture::new().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    seed_models(
        &database.mysql,
        &format!("http://{}", listener.local_addr().unwrap()),
    )
    .await;
    let provider = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        assert_eq!(
            model_request(&mut stream).await,
            "post /v1/headers/responses http/1.1"
        );
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            .await
            .unwrap();
    });
    let app = HttpApp::start(database.mysql.clone()).await;
    let client = brz_http::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({"sub":"llm-proxy-e2e","scope":"model:inference","model_kind_id":1,"exp":chrono::Utc::now().timestamp()+300}),
        &jsonwebtoken::EncodingKey::from_secret(JWT_KEY.as_bytes()),
    ).unwrap();
    for (name, expected) in [("slow-stream", 403), ("slow-headers[1m]", 200)] {
        let response = client
            .post(&app.url)
            .unwrap()
            .header("authorization", format!("Bearer {token}"))
            .header("x-wegent-model-type", "user")
            .header("x-wegent-model-namespace", "default")
            .header("x-wegent-model-user-id", "7")
            .header("content-type", "application/json")
            .body(json!({"model":name,"input":"llm-proxy-timeout-e2e"}).to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), expected);
    }
    provider.await.unwrap();
    app.stop().await;
    database.close().await;
}
