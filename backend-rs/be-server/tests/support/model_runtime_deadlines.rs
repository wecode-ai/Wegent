// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The real gateway must release its only MySQL connection before waiting for chat-shell.

use super::{
    fixture::Fixture,
    llm_proxy_timeouts::{HttpApp, advance_time, authenticated_post, read_model_post, seed_models},
};
use serde_json::{Value, json};
use std::{env, net::SocketAddr, time::Duration};
use tokio::{
    io::{AsyncReadExt as _, AsyncWriteExt as _},
    net::{TcpListener, TcpStream},
    process::Command,
    time::{Instant, timeout},
};

const CHILD: &str = "WEGENT_TEST_MODEL_RUNTIME_LISTENER";
const DELAY: Duration = Duration::from_secs(31);
const EVENT: &str = "data: {\"delta\":\"slow\"}\n\n";

#[tokio::test]
#[ignore = "requires disposable MySQL and Redis; invoked by Backend Rust CI"]
async fn slow_chat_shell_releases_mysql_for_json_and_sse() {
    if let Ok(address) = env::var(CHILD) {
        return verify_gateway(address.parse().unwrap()).await;
    }
    // Isolate CHAT_SHELL_URL from parallel tests and keep the ephemeral port bound.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let mut child = Command::new(env::current_exe().unwrap())
        .args([
            "--ignored",
            "--exact",
            "model_runtime_deadlines::slow_chat_shell_releases_mysql_for_json_and_sse",
            "--nocapture",
        ])
        .env(CHILD, address.to_string())
        .env("CHAT_SHELL_URL", format!("http://{address}"))
        .env("CHAT_SHELL_TOKEN", "test-only")
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    // The first socket is the scheduling barrier. A child matching zero tests cannot pass.
    let (mut barrier, _) = timeout(Duration::from_secs(5), listener.accept())
        .await
        .expect("gateway test child did not connect")
        .unwrap();
    for stream in [false, true] {
        timeout(
            Duration::from_secs(10),
            serve_model(&listener, &mut barrier, stream),
        )
        .await
        .expect("chat-shell did not receive a request and database probe");
    }
    assert!(
        timeout(Duration::from_secs(10), child.wait())
            .await
            .expect("gateway test did not finish")
            .unwrap()
            .success()
    );
}

async fn serve_model(listener: &TcpListener, barrier: &mut TcpStream, stream: bool) {
    let (mut socket, _) = listener.accept().await.unwrap();
    let (head, body) = read_model_post(&mut socket).await;
    assert!(head.starts_with("post /v1/responses "));
    assert_eq!(body["model"], "provider-model");
    assert_eq!(body["stream"], stream);
    // Withhold headers until the gateway process has probed MySQL and advanced its clock.
    barrier.write_u8(1).await.unwrap();
    assert_eq!(barrier.read_u8().await.unwrap(), 2);
    let (mime, payload) = if stream {
        ("text/event-stream", EVENT)
    } else {
        ("application/json", r#"{"output_text":"slow"}"#)
    };
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
}

async fn verify_gateway(address: SocketAddr) {
    assert!(address.ip().is_loopback());
    let mut barrier = TcpStream::connect(address).await.unwrap();
    for variable in ["DATABASE_URL", "REDIS_URL"] {
        let url = url::Url::parse(&env::var(variable).unwrap()).unwrap();
        assert_eq!(url.host_str(), Some("127.0.0.1"));
    }
    let db = Fixture::with_query_timeout(Duration::from_secs(30)).await;
    seed_models(&db.mysql, &format!("http://{address}")).await;
    let app = HttpApp::start_with(db.mysql.clone(), None, Duration::from_secs(600)).await;
    let mut url = url::Url::parse(&app.url).unwrap();
    url.set_path("/api/model-runtime/responses");
    let client = brz_http::Client::builder()
        .timeout(Duration::from_secs(60))
        .read_timeout(Duration::from_secs(60))
        .build()
        .unwrap();
    for stream in [false, true] {
        let request = authenticated_post(&client, url.as_str()).unwrap().json(&json!({
            "model": "slow-headers", "input": "test", "stream": stream,
            "model_ref": {"name":"slow-headers","type":"user","namespace":"default","resource_user_id":7}
        }));
        let gate = async {
            assert_eq!(barrier.read_u8().await.unwrap(), 1);
            timeout(
                Duration::from_secs(2),
                db.mysql.execute("SET @runtime_probe = 1", ()),
            )
            .await
            .expect("chat-shell wait held the only MySQL connection")
            .unwrap();
            advance_time(DELAY).await;
            barrier.write_u8(2).await.unwrap();
        };
        let start = Instant::now();
        let ((), result) = tokio::join!(gate, request.send());
        let response = result.unwrap();
        assert!(start.elapsed() >= DELAY);
        assert_eq!(response.status().as_u16(), 200);
        let body = response.text().await.unwrap();
        if stream {
            assert_eq!(body, EVENT);
        } else {
            let result: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(result["output_text"], "slow");
            assert_eq!(result["model"], "provider-model");
        }
    }
    app.stop().await;
    db.close().await;
}
