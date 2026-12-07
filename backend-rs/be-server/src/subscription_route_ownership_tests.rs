// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

const PATH: &str = "/api/mcp/subscription/sse";

#[test]
fn route_table_selects_only_the_registered_subscription_sse_get() {
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(table.matches(&http::Method::GET, PATH));
    for method in [
        http::Method::POST,
        http::Method::HEAD,
        http::Method::DELETE,
        http::Method::OPTIONS,
    ] {
        assert!(!table.matches(&method, PATH));
    }
    assert!(!table.matches(&http::Method::GET, "/mcp/subscription/sse"));
    assert!(
        wegent_subscriptions::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == PATH && methods & GET != 0)
    );
}

#[tokio::test]
async fn subscription_sse_get_preserves_stream_headers_and_protocol_errors() {
    use std::{sync::Arc, time::Duration};

    let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start(|_| Vec::new()).await;
    let app = crate::app_test_support::app(fixture.mysql.clone());
    let router = wegent_subscriptions::routes(Arc::new(wegent_subscriptions::SubscriptionState {
        mysql: app.mysql.clone(),
        redis: None,
        auth: app.auth.clone(),
        workspace_repository: Arc::clone(&app.workspace_repository),
    }))
    .unwrap();
    let server = brz_http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        router,
        crate::auth::AppAuthenticator::new(app.authentication_services()),
    )
    .await
    .unwrap();
    let address = server.local_addr().unwrap();
    let task = tokio::spawn(server.serve_until(std::future::pending()));
    let client = brz_http::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap();
    let url = format!("http://{address}{PATH}");
    let response = client
        .get(url.as_str())
        .unwrap()
        .header("accept", "text/event-stream")
        .send()
        .await
        .expect("subscription SSE response head before the first ping");
    assert_eq!(response.status(), http::StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    assert_eq!(
        response.headers()["cache-control"],
        "no-cache, no-transform"
    );
    assert_eq!(response.headers()["x-accel-buffering"], "no");
    assert!(!response.headers().contains_key("content-length"));
    assert!(!response.headers().contains_key("mcp-session-id"));
    drop(response);

    let response = client
        .get(url)
        .unwrap()
        .header("accept", "text/event-stream")
        .header(
            "mcp-protocol-version",
            http::HeaderValue::from_bytes(b"\xe9").unwrap(),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), http::StatusCode::BAD_REQUEST);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(
        body["error"]["message"],
        "Bad Request: Unsupported protocol version: é. Supported versions: 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25"
    );
    task.abort();
}

#[test]
fn registered_route_keeps_python_ownership() {
    const PATH: &str = "/api/subscriptions/preview/:preview_id/confirm";
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    assert!(
        !config
            .routes
            .iter()
            .any(|rule| rule.path == PATH && rule.methods.iter().any(|method| method == "POST")),
        "POST {PATH} must remain on Python until cutover"
    );
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(!table.matches(
        &http::Method::POST,
        "/api/subscriptions/preview/preview_26d9d11d/confirm"
    ));

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const POST: u16 = 1 << 5;
    let registered = wegent_subscriptions::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & POST != 0);
    assert!(registered, "POST {PATH} must be registered by the router");
}

/// Deferred APIs retain Python ownership and registered Rust implementations.
#[test]
fn deferred_route_keeps_python_ownership_and_handler_registration() {
    const PATH: &str = "/api/users/me/subscription-invitations";
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    assert!(
        !config
            .routes
            .iter()
            .any(|rule| rule.path == PATH && rule.methods.iter().any(|method| method == "GET")),
        "GET {PATH} must remain on Python"
    );
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(!table.matches(&http::Method::GET, PATH));
    // Other methods also retain Python ownership.
    for method in [
        http::Method::POST,
        http::Method::PUT,
        http::Method::PATCH,
        http::Method::DELETE,
    ] {
        assert!(!table.matches(&method, PATH));
    }

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered = wegent_subscriptions::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}
