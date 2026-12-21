// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

use super::*;

// gzip of {"endpoint":"wss://example.invalid/stream?version=1","ticket":"encoded+ /?&"}.
const GZIP_TICKET: &[u8] = &[
    0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0xab, 0x56, 0x4a, 0xcd, 0x4b, 0x29,
    0xc8, 0xcf, 0xcc, 0x2b, 0x51, 0xb2, 0x52, 0x2a, 0x2f, 0x2e, 0xb6, 0xd2, 0xd7, 0x4f, 0xad, 0x48,
    0xcc, 0x2d, 0xc8, 0x49, 0xd5, 0xcb, 0xcc, 0x2b, 0x4b, 0xcc, 0xc9, 0x4c, 0xd1, 0x2f, 0x2e, 0x29,
    0x4a, 0x4d, 0xcc, 0xb5, 0x2f, 0x4b, 0x2d, 0x2a, 0xce, 0xcc, 0xcf, 0xb3, 0x35, 0x54, 0xd2, 0x51,
    0x2a, 0xc9, 0x4c, 0xce, 0x4e, 0x05, 0xe9, 0x48, 0xcd, 0x4b, 0xce, 0x4f, 0x49, 0x4d, 0xd1, 0x56,
    0xd0, 0xb7, 0x57, 0x53, 0xaa, 0x05, 0x00, 0xc6, 0xce, 0xff, 0x3b, 0x4d, 0x00, 0x00, 0x00,
];

#[tokio::test]
async fn gateway_open_sends_the_registered_topics_and_encodes_the_returned_ticket() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = server.local_addr().unwrap();
    let gateway = tokio::spawn(async move {
        let mut connection = BufReader::new(server.accept().await.unwrap().0);
        let mut line = String::new();
        connection.read_line(&mut line).await.unwrap();
        assert_eq!(line, "POST /v1.0/gateway/connections/open HTTP/1.1\r\n");
        let mut length = None;
        let mut user_agent = None;
        loop {
            line.clear();
            assert_ne!(connection.read_line(&mut line).await.unwrap(), 0);
            if line == "\r\n" {
                break;
            }
            if let Some(value) = line.strip_prefix("content-length:") {
                length = Some(value.trim().parse::<usize>().unwrap());
            }
            if let Some(value) = line.strip_prefix("user-agent:") {
                user_agent = Some(value.trim().to_owned());
            }
        }
        assert_eq!(user_agent.as_deref(), Some(USER_AGENT));
        let mut body = vec![0; length.unwrap()];
        connection.read_exact(&mut body).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({
                "clientId": "test-app",
                "clientSecret": "test-secret",
                "subscriptions": [
                    {"type": "CALLBACK", "topic": "/v1.0/im/bot/messages/get"},
                    {"type": "CALLBACK", "topic": "/v1.0/card/instances/callback"},
                ],
                "ua": UNION_STREAM_UA,
                "localIp": "192.0.2.1",
            })
        );
        connection
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-encoding: gzip\r\ncontent-length: {}\r\n\r\n",
                    GZIP_TICKET.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        connection.write_all(GZIP_TICKET).await.unwrap();
    });
    let gateway_client = StreamGateway::new(Client::builder()).unwrap();
    let ticket = open_at(
        &gateway_client.0,
        &format!("http://{address}/v1.0/gateway/connections/open"),
        &CardCredentials {
            client_id: "test-app".to_owned(),
            client_secret: "test-secret".to_owned(),
        },
        Ipv4Addr::new(192, 0, 2, 1),
        &[CallbackTopic::ChatbotMessage, CallbackTopic::CardAction],
    )
    .await
    .unwrap();
    gateway.await.unwrap();
    assert_eq!(
        ticket.into_websocket_url().as_str(),
        "wss://example.invalid/stream?version=1&ticket=encoded%2B+%2F%3F%26"
    );
}

#[test]
fn insecure_or_already_ticketed_endpoints_are_rejected() {
    for endpoint in [
        "ws://example.invalid/stream",
        "wss://example.invalid/stream?ticket=existing",
        "not a url",
    ] {
        let error = websocket_ticket(OpenResponse {
            endpoint: endpoint.to_owned(),
            ticket: "test-ticket".to_owned(),
        })
        .err()
        .expect("invalid endpoint must be rejected");
        assert!(
            is_invalid_stream_configuration(&error),
            "endpoint {endpoint} must be a permanent configuration error"
        );
    }
    let error = websocket_ticket(OpenResponse {
        endpoint: "wss://example.invalid/stream".to_owned(),
        ticket: String::new(),
    })
    .err()
    .expect("empty ticket must be rejected");
    assert!(is_invalid_stream_configuration(&error));
}

#[tokio::test]
async fn gateway_open_outlives_a_caller_read_deadline() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = server.local_addr().unwrap();
    let gateway = tokio::spawn(async move {
        let mut connection = BufReader::new(server.accept().await.unwrap().0);
        let mut line = String::new();
        let mut length = None;
        loop {
            line.clear();
            if connection.read_line(&mut line).await.unwrap() == 0 {
                return;
            }
            if line == "\r\n" {
                break;
            }
            if let Some(value) = line.strip_prefix("content-length:") {
                length = Some(value.trim().parse::<usize>().unwrap());
            }
        }
        let mut body = vec![0; length.unwrap_or(0)];
        connection.read_exact(&mut body).await.unwrap();
        // Hold the response: the gateway owns the wait for its own response
        // bound rather than the caller's transport read deadline.
        std::future::pending::<()>().await;
    });
    let gateway_client = StreamGateway::new(
        Client::builder()
            .connect_timeout(std::time::Duration::from_secs(5))
            .read_timeout(std::time::Duration::from_millis(100)),
    )
    .unwrap();
    let result = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        open_at(
            &gateway_client.0,
            &format!("http://{address}/v1.0/gateway/connections/open"),
            &CardCredentials {
                client_id: "test-app".to_owned(),
                client_secret: "test-secret".to_owned(),
            },
            Ipv4Addr::new(192, 0, 2, 1),
            &[CallbackTopic::ChatbotMessage],
        ),
    )
    .await;
    assert!(
        result.is_err(),
        "the gateway open must still be waiting after the caller's read deadline"
    );
    gateway.abort();
}
