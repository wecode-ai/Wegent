// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Test a user-supplied MCP connection without installing the server.
use crate::auth::SessionUser;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, time::Duration};
use wegent_connector_apps::list_tools_for_transport;

#[derive(Deserialize)]
struct TestRequest {
    server_name: String,
    server_config: ServerConfig,
}

#[derive(Deserialize)]
struct ServerConfig {
    #[serde(rename = "type")]
    transport: Option<String>,
    url: Option<String>,
    headers: Option<BTreeMap<String, String>>,
}

#[derive(Serialize)]
struct ToolInfo {
    name: String,
    description: String,
}

#[derive(Serialize)]
struct TestResponse {
    success: bool,
    error: Option<&'static str>,
    tools: Vec<ToolInfo>,
}

impl TestResponse {
    fn failure(error: &'static str) -> Self {
        Self {
            success: false,
            error: Some(error),
            tools: vec![],
        }
    }
}

#[brz_http_server::post("/api/mcp-providers/test")]
async fn test_mcp_connection(#[auth] _user: SessionUser, body: TestRequest) -> TestResponse {
    probe(body).await
}

async fn probe(request: TestRequest) -> TestResponse {
    let config = request.server_config;
    let transport = match config.transport.as_deref() {
        Some("stdio") => return TestResponse::failure("stdio type is not testable"),
        Some("sse") => "sse",
        Some("http" | "streamable-http" | "streamable_http") | None => "streamable-http",
        _ => return empty_result(),
    };
    let Some(url) = config.url else {
        return empty_result();
    };
    let headers: Vec<_> = config.headers.unwrap_or_default().into_iter().collect();
    let discovery = list_tools_for_transport(transport, &url, &headers);
    match tokio::time::timeout(Duration::from_secs(15), discovery).await {
        Err(_) => TestResponse::failure("Connection timed out (15s)"),
        // MCPClient.connect isolates individual server failures. With a single
        // failed server, get_tools() returns an empty list.
        Ok(Err(_)) => empty_result(),
        Ok(Ok(tools)) => TestResponse {
            success: true,
            error: None,
            tools: tools
                .into_iter()
                .map(|tool| ToolInfo {
                    name: format!("{}_{}", request.server_name, tool.name),
                    description: tool.description.unwrap_or_default(),
                })
                .collect(),
        },
    }
}

fn empty_result() -> TestResponse {
    TestResponse {
        success: true,
        error: None,
        tools: vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    #[test]
    fn registered_once_for_post() {
        let methods: Vec<_> = crate::registered_routes()
            .into_iter()
            .filter_map(|(path, method)| (path == "/api/mcp-providers/test").then_some(method))
            .collect();
        assert_eq!(methods, [1 << 5]);
    }

    #[tokio::test]
    async fn stdio_is_not_executed() {
        let body = serde_json::from_value(
            json!({"server_name":"local","server_config":{"type":"stdio","command":"ignored"}}),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(probe(body).await).unwrap(),
            json!({"success":false,"error":"stdio type is not testable","tools":[]})
        );
    }

    #[tokio::test]
    async fn http_discovery_authenticates_each_message_and_prefixes_tools() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for (method, status, reply) in [
                (
                    "initialize",
                    200,
                    r#"{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2025-11-25"}}"#,
                ),
                ("notifications/initialized", 202, ""),
                (
                    "tools/list",
                    200,
                    r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"find","description":"Search","inputSchema":{}},{"name":"open"}],"nextCursor":""}}"#,
                ),
            ] {
                let mut stream = BufReader::new(listener.accept().await.unwrap().0);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert_ne!(stream.read_line(&mut headers).await.unwrap(), 0);
                }
                let headers = headers.to_ascii_lowercase();
                assert!(headers.starts_with("post /mcp "));
                assert!(headers.contains("authorization: bearer example\r\n"));
                assert_eq!(
                    headers.contains("mcp-protocol-version: 2025-11-25\r\n"),
                    method != "initialize"
                );
                let len = headers
                    .lines()
                    .find_map(|h| h.strip_prefix("content-length: "))
                    .unwrap()
                    .parse()
                    .unwrap();
                let mut body = vec![0; len];
                stream.read_exact(&mut body).await.unwrap();
                let message: Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(message["method"], method);
                let response = format!(
                    "HTTP/1.1 {status} OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{reply}",
                    reply.len()
                );
                stream
                    .get_mut()
                    .write_all(response.as_bytes())
                    .await
                    .unwrap();
            }
        });
        let body = serde_json::from_value(json!({
            "server_name": "example",
            "server_config": {
                "type": "http", "url": url,
                "headers": {"Authorization": "Bearer example"}
            }
        }))
        .unwrap();
        let result = probe(body).await;
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({"success":true,"error":null,"tools":[{"name":"example_find","description":"Search"},{"name":"example_open","description":""}]})
        );
        server.await.unwrap();
    }
}
