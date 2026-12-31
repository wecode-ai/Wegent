// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Model runtime protocol contract with a single MySQL connection.
//! The loopback Chat Shell withholds headers until that connection is reusable.

use super::{
    fixture::Fixture,
    http_e2e::require_loopback_services,
    llm_proxy_timeouts::{HttpApp, advance_time, proxy_builder, seed_models},
};
use serde_json::json;
use std::time::Duration;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    time::timeout,
};

async fn respond(listener: &TcpListener, db: &Fixture, stream: bool, delay: Duration) {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut input = BufReader::new(&mut socket);
    let mut headers = String::new();
    while !headers.ends_with("\r\n\r\n") {
        assert!(input.read_line(&mut headers).await.unwrap() > 0);
    }
    assert!(headers.starts_with("POST /v1/responses "));
    let length = headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().unwrap())
        })
        .unwrap();
    let mut body = vec![0; length];
    input.read_exact(&mut body).await.unwrap();
    let request: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(request["stream"], stream);
    assert_eq!(request["model"], "provider-model");

    timeout(Duration::from_secs(2), db.mysql.execute("SELECT 1", ()))
        .await
        .expect("model runtime held the sole connection while waiting for headers")
        .unwrap();
    if !delay.is_zero() {
        // Advance only after the sole connection has been reused and before any headers.
        advance_time(delay).await;
    }
    let (mime, data) = if stream {
        (
            "text/event-stream",
            "data: {\"delta\":\"ok\"}\n\ndata: [DONE]\n\n",
        )
    } else {
        ("application/json", r#"{"output_text":"ok"}"#)
    };
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",
        data.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable MySQL and Redis; CI runs the Responses HTTP suite"]
async fn releases_connection_before_chat_shell_headers() {
    verify_responses(Duration::ZERO).await;
}

#[tokio::test]
#[ignore = "requires disposable MySQL and Redis; CI runs the Responses HTTP suite"]
async fn json_and_sse_survive_the_mysql_deadline() {
    verify_responses(Duration::from_secs(31)).await;
}

async fn verify_responses(delay: Duration) {
    // Both cases bind the same configured chat-shell port, even under parallel libtest.
    static PORT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = PORT.lock().await;
    require_loopback_services();
    let upstream =
        std::env::var("CHAT_SHELL_URL").unwrap_or_else(|_| "http://localhost:8100".into());
    let address = upstream.strip_prefix("http://").unwrap();
    let (host, port) = address.split_once(':').unwrap();
    assert!(matches!(host, "localhost" | "127.0.0.1"));
    let listener = TcpListener::bind(("127.0.0.1", port.parse().unwrap()))
        .await
        .unwrap();
    let db = if delay.is_zero() {
        Fixture::new().await
    } else {
        Fixture::with_query_timeout(Duration::from_secs(30)).await
    };
    seed_models(&db.mysql, &upstream).await;
    let app = HttpApp::start_with(db.mysql.clone(), None, delay + Duration::from_secs(15)).await;
    let url = url::Url::parse(&app.url)
        .unwrap()
        .join("/api/model-runtime/responses")
        .unwrap();
    let client = brz_http::Client::builder()
        .read_timeout(delay + Duration::from_secs(5))
        .build()
        .unwrap();
    let request = |name: &str, stream: bool| {
        proxy_builder(&client, url.as_str(), "headers")
            .unwrap()
            .body(
                json!({"input":"hello", "model":"test", "stream":stream,
                "model_ref":{"type":"user","name":name,"resource_user_id":7,"namespace":"default"}})
                .to_string(),
            )
            .timeout(delay + Duration::from_secs(5))
            .send()
    };
    tokio::select! {
        _ = listener.accept() => panic!("missing model must not dispatch to Chat Shell"),
        result = request("missing", false) => assert_eq!(result.unwrap().status().as_u16(), 404),
    }
    for stream in [false, true] {
        let start = tokio::time::Instant::now();
        let (response, ()) = timeout(delay + Duration::from_secs(6), async {
            tokio::join!(
                request("slow-headers", stream),
                respond(&listener, &db, stream, delay)
            )
        })
        .await
        .expect("expected a model request and a complete response");
        assert!(start.elapsed() >= delay);
        let response = response.unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let text = response.text().await.unwrap();
        if stream {
            assert!(text.contains("data: {\"delta\":\"ok\"}"), "{text}");
        } else {
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&text).unwrap()["output_text"],
                "ok"
            );
        }
    }
    app.stop().await;
    db.close().await;
}
