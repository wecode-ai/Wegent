// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use axum::{http::StatusCode, response::IntoResponse, routing::post, Json, Router};
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::test]
async fn hosted_command_stdio_uses_its_own_bearer_and_forwards_responses() {
    let home = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port().to_string();
    let token = uuid::Uuid::new_v4().to_string();
    let expected = format!("Bearer {token}");
    let app = Router::new().route(
        "/execution/command-mcp",
        post(move |headers: axum::http::HeaderMap, Json(request): Json<Value>| {
            let authorized = headers["authorization"] == expected;
            async move {
                if !authorized {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                match request["method"].as_str() {
                    Some("initialize") => Json(json!({
                        "jsonrpc":"2.0","id":request["id"],
                        "result":{"protocolVersion":"2025-03-26"}
                    })).into_response(),
                    Some("notifications/initialized") => StatusCode::ACCEPTED.into_response(),
                    Some("tools/call") => Json(json!({
                        "jsonrpc":"2.0","id":request["id"],
                        "result":{"content":[{"type":"text","text":"approved output"}],"isError":false}
                    })).into_response(),
                    _ => StatusCode::BAD_REQUEST.into_response(),
                }
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut process = tokio::process::Command::new(env!("CARGO_BIN_EXE_wegent-executor"))
        .args(["space-mcp-server", "--hosted-command-execution"])
        .env("WEGENT_EXECUTOR_HOME", home.path())
        .env("WEWORK_HOSTED_COMMAND_MCP_PORT", port)
        .env("WEWORK_HOSTED_COMMAND_MCP_TOKEN", token)
        .env("WEWORK_ISSUE_MCP_PORT", "1")
        .env("WEWORK_ISSUE_MCP_TOKEN", uuid::Uuid::new_v4().to_string())
        .env("HTTP_PROXY", "http://127.0.0.1:1")
        .env("ALL_PROXY", "http://127.0.0.1:1")
        .env("NO_PROXY", "")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = process.stdin.take().unwrap();
    let mut output = process.stdout.take().unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        input
            .write_all(
                concat!(
                    "{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"initialize\"}\n",
                    "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
                    "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\"}\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        drop(input);
        let mut output_text = String::new();
        output.read_to_string(&mut output_text).await.unwrap();
        let exit = process.wait_with_output().await.unwrap();
        assert!(
            exit.status.success(),
            "{}",
            String::from_utf8_lossy(&exit.stderr)
        );
        output_text
    })
    .await
    .expect("the stdio bridge must forward the final response before closing");
    server.abort();
    let frames = result
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0]["id"], 0);
    assert_eq!(frames[0]["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(frames[1]["id"], 1);
    assert_eq!(frames[1]["result"]["content"][0]["text"], "approved output");
}
