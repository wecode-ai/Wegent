// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Exercise the stateless MCP endpoints through the assembled gateway routes.

use brz_http_server::StatusCode;
use serde_json::{Value, json};

#[test]
fn post_cutover_selects_the_recorded_transport_method() {
    const PATH: &str = "/api/mcp/prompt-optimization/sse";
    let table = crate::app_test_support::cutover_route_table(&[(PATH, &["POST"])]);
    assert!(table.matches(&http::Method::POST, PATH));
    assert!(!table.matches(&http::Method::GET, PATH));
}

async fn post(path: &str, version: Option<&str>, body: Value) -> (StatusCode, Value) {
    let db = crate::sql_test_support::mysql_rows::MysqlRows::start(|_| {
        panic!("anonymous calls and handshakes must not read MySQL")
    })
    .await;
    let app = crate::app_test_support::app(db.mysql.clone());
    let routes = crate::app_test_support::server_routes(app.clone()).unwrap();
    let server = crate::http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        routes,
        crate::auth::AppAuthenticator::new(app.authentication_services()),
    )
    .await
    .unwrap();
    let url = format!("http://{}/api/mcp/{path}/sse", server.local_addr().unwrap());
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let serving = tokio::spawn(async move {
        server
            .serve_until(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });
    let mut builder = brz_http::Client::new()
        .post(&url)
        .unwrap()
        .header("Accept", "application/json, text/event-stream");
    if let Some(version) = version {
        builder = builder.header("mcp-protocol-version", version);
    }
    let response = builder.json(&body).send().await.unwrap();
    let status = response.status();
    let value = response.json::<Value>().await.unwrap();
    let _ = stop.send(());
    serving.await.unwrap();
    assert!(db.requests().is_empty());
    (status, value)
}

#[tokio::test]
async fn recorded_discover_probe_is_rejected_before_dispatch() {
    let body = json!({"jsonrpc":"2.0","id":"server-discover-probe-1","method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}});
    let (status, value) = post("image", Some("2026-07-28"), body).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        value,
        json!({
            "jsonrpc": "2.0",
            "id": "server-error",
            "error": {
                "code": -32600,
                "message": "Bad Request: Unsupported protocol version: 2026-07-28. Supported versions: 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25"
            }
        })
    );
}

#[tokio::test]
async fn post_initialize_returns_the_handshake() {
    let body = json!({"method":"initialize","params":{"protocolVersion":"2025-11-25"},"jsonrpc":"2.0","id":0});
    let (status, value) = post("image", None, body).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value["result"]["serverInfo"]["name"], "wegent-image-mcp");
}

#[tokio::test]
async fn unauthenticated_call_does_not_resolve_the_model() {
    let body = json!({"method":"tools/call","params":{"name":"generate_video","arguments":{"prompt":"p"}},"jsonrpc":"2.0","id":0});
    let (status, value) = post("video", None, body).await;
    assert_eq!(status, StatusCode::OK);
    let reply = value["result"]["content"][0]["text"].as_str().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(reply).unwrap()["error"],
        "Authentication required"
    );
}
