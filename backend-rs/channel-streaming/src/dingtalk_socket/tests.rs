// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::sync::Arc;

use brz_http::{Client, Url, reqwest::redirect};
use serde_json::{Value, json};
use tokio::io::{AsyncWriteExt, duplex};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::protocol::{Message, Role};
use tokio_tungstenite::{WebSocketStream, accept_hdr_async};

use super::*;

#[derive(Default)]
struct TestCallbacks {
    entered: Notify,
    release: Notify,
    finished: Arc<Notify>,
}

impl StreamCallback for TestCallbacks {
    async fn handle(&self, event: StreamEvent) -> CallbackResponse {
        assert_eq!(event.channel_id(), 19);
        let _finished = FinishOnDrop(Arc::clone(&self.finished));
        if event.topic == CallbackTopic::ChatbotMessage {
            assert_eq!(event.data["msgId"], "chatbot-business-id");
            assert_eq!(event.request_id.as_deref(), Some("source-request"));
            self.entered.notify_one();
            self.release.notified().await;
            CallbackResponse {
                code: 200,
                response: "OK".to_owned(),
            }
        } else {
            assert_eq!(event.data["outTrackId"], "card-track");
            CallbackResponse {
                code: 400,
                response: "无效的卡片 ID".to_owned(),
            }
        }
    }
}

struct FinishOnDrop(Arc<Notify>);

impl Drop for FinishOnDrop {
    fn drop(&mut self) {
        self.0.notify_one();
    }
}

#[tokio::test]
async fn upgrades_dispatches_control_frames_and_correlates_concurrent_callbacks() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!(
        "ws://{}/gateway?ticket=offline",
        listener.local_addr().unwrap()
    );
    let http = Client::builder()
        .configure(|builder| {
            builder
                .no_proxy()
                .http1_only()
                .redirect(redirect::Policy::none())
        })
        .build()
        .unwrap();
    let callbacks = TestCallbacks::default();
    let server = async {
        let (stream, _) = listener.accept().await.unwrap();
        // The tungstenite server callback fixes its error type to an HTTP response.
        #[allow(clippy::result_large_err)]
        let mut socket = accept_hdr_async(stream, |request: &Request, response: Response| {
            assert_eq!(request.uri(), "/gateway?ticket=offline");
            Ok(response)
        })
        .await
        .unwrap();

        socket.send(chatbot()).await.unwrap();
        callbacks.entered.notified().await;
        socket
            .send(frame(
                "CALLBACK",
                "/v1.0/card/instances/callback",
                "card-stream-id",
                json!({"outTrackId":"card-track"}),
            ))
            .await
            .unwrap();
        assert_ack(
            &mut socket,
            "card-stream-id",
            400,
            "",
            json!({"response":"无效的卡片 ID"}),
        )
        .await;
        socket
            .send(frame(
                "SYSTEM",
                "ping",
                "ping-id",
                json!({"opaque":"payload"}),
            ))
            .await
            .unwrap();
        assert_ack(
            &mut socket,
            "ping-id",
            200,
            "OK",
            json!({"opaque":"payload"}),
        )
        .await;

        callbacks.release.notify_one();
        assert_ack(
            &mut socket,
            "chatbot-stream-id",
            200,
            "",
            json!({"response":"OK"}),
        )
        .await;
        socket
            .send(frame("SYSTEM", "disconnect", "disconnect-id", json!({})))
            .await
            .unwrap();
        assert_ack(&mut socket, "disconnect-id", 200, "OK", json!({})).await;
        assert!(matches!(socket.next().await, Some(Ok(Message::Close(_)))));
    };

    let client = async {
        let socket = handshake::upgrade(&http, Url::parse(&endpoint).unwrap())
            .await
            .unwrap();
        dispatch(19, socket, &callbacks).await.unwrap();
    };
    timeout(Duration::from_secs(2), async {
        tokio::join!(client, server);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn dropping_session_cancels_pending_callback() {
    let (client_stream, server_stream) = duplex(2048);
    let callbacks = Arc::new(TestCallbacks::default());
    let finished = Arc::clone(&callbacks.finished);
    let worker = tokio::spawn({
        let callbacks = Arc::clone(&callbacks);
        async move {
            let client =
                WebSocket::from_stream(client_stream, yawc::Role::Client, yawc::Options::default())
                    .unwrap();
            dispatch(19, client, callbacks.as_ref()).await
        }
    });
    let mut server = WebSocketStream::from_raw_socket(server_stream, Role::Server, None).await;
    server.send(chatbot()).await.unwrap();
    timeout(Duration::from_secs(1), callbacks.entered.notified())
        .await
        .unwrap();
    worker.abort();
    assert!(worker.await.unwrap_err().is_cancelled());
    timeout(Duration::from_secs(1), finished.notified())
        .await
        .unwrap();
}

#[tokio::test]
async fn offers_source_permessage_deflate_and_decodes_a_compressed_wire_frame() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = Url::parse(&format!(
        "ws://{}/gateway?ticket=offline",
        listener.local_addr().unwrap()
    ))
    .unwrap();
    let http = Client::builder()
        .configure(|builder| builder.no_proxy().http1_only())
        .build()
        .unwrap();
    let server = async {
        let (stream, _) = listener.accept().await.unwrap();
        #[allow(clippy::result_large_err)]
        let socket = accept_hdr_async(stream, |request: &Request, mut response: Response| {
            assert_eq!(
                request.headers()["sec-websocket-extensions"],
                handshake::DEFLATE_OFFER
            );
            assert_eq!(
                request.headers()["user-agent"],
                handshake::STREAM_USER_AGENT
            );
            assert_eq!(request.headers()["accept"], "*/*");
            assert_eq!(request.headers()["accept-encoding"], "gzip");
            response.headers_mut().insert(
                "sec-websocket-extensions",
                "permessage-deflate".parse().unwrap(),
            );
            Ok(response)
        })
        .await
        .unwrap();
        let mut stream = socket.into_inner();
        // RFC 7692's compressed Hello, prefixed by an unmasked FIN/RSV1 text frame.
        stream
            .write_all(&[0xc1, 7, 0xf2, 0x48, 0xcd, 0xc9, 0xc9, 0x07, 0x00])
            .await
            .unwrap();
    };
    let client = async {
        let mut socket = handshake::upgrade(&http, endpoint).await.unwrap();
        let frame = socket.next_frame().await.unwrap();
        assert_eq!(frame.opcode(), OpCode::Text);
        assert_eq!(frame.payload().as_ref(), b"Hello");
    };
    timeout(Duration::from_secs(2), async {
        tokio::join!(client, server);
    })
    .await
    .unwrap();
}

#[tokio::test(start_paused = true)]
async fn finite_retry_uses_source_schedule_and_resets_after_clean_close() {
    let start = Instant::now();
    let attempts = std::cell::RefCell::new(Vec::new());
    let outcome = retry_sessions(2, || async {
        let mut attempts = attempts.borrow_mut();
        attempts.push(start.elapsed().as_secs());
        if attempts.len() == 4 {
            Ok(())
        } else {
            bail!("gateway unavailable")
        }
    })
    .await;
    assert_eq!(
        attempts.into_inner(),
        [0, 1, 3, 7, 8, 9, 11, 15, 23, 39, 71, 131, 191, 251, 311]
    );
    assert!(outcome.unwrap_err().to_string().contains("10 retries"));
}

#[tokio::test(start_paused = true)]
async fn invalid_configuration_stops_without_reconnecting() {
    let attempts = std::cell::Cell::new(0_u32);
    let outcome = retry_sessions(2, || async {
        attempts.set(attempts.get() + 1);
        Err(invalid_stream_configuration(
            "DingTalk Stream returned an invalid WebSocket endpoint",
        ))
    })
    .await;
    assert_eq!(attempts.get(), 1);
    let error = outcome.unwrap_err();
    assert!(is_invalid_stream_configuration(&error));
    assert!(!error.to_string().contains("retries exhausted"));
}

fn chatbot() -> Message {
    Message::text(
        json!({
            "type": "CALLBACK",
            "headers": {
                "topic": "/v1.0/im/bot/messages/get",
                "messageId": "chatbot-stream-id",
                "X-Request-ID": " source-request "
            },
            "data": "{\"msgId\":\"chatbot-business-id\"}"
        })
        .to_string(),
    )
}

fn frame(kind: &str, topic: &str, message_id: &str, data: Value) -> Message {
    Message::text(
        json!({
            "type": kind,
            "headers": {"topic": topic, "messageId": message_id},
            "data": data.to_string()
        })
        .to_string(),
    )
}

async fn assert_ack<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    message_id: &str,
    code: u16,
    message: &str,
    data: Value,
) {
    let wire = socket.next().await.unwrap().unwrap().into_text().unwrap();
    let ack: Value = serde_json::from_str(&wire).unwrap();
    let payload: Value = serde_json::from_str(ack["data"].as_str().unwrap()).unwrap();
    assert_eq!(ack["code"], code);
    assert_eq!(ack["message"], message);
    assert_eq!(
        ack["headers"],
        json!({"messageId": message_id, "contentType": "application/json"})
    );
    assert_eq!(payload, data);
}

#[tokio::test]
async fn saturated_callbacks_reject_overflow_and_keep_system_frames_live() {
    let (client_stream, server_stream) = duplex(65536);
    let callbacks = Arc::new(TestCallbacks::default());
    let worker = tokio::spawn({
        let callbacks = Arc::clone(&callbacks);
        async move {
            let client =
                WebSocket::from_stream(client_stream, yawc::Role::Client, yawc::Options::default())
                    .unwrap();
            dispatch(19, client, callbacks.as_ref()).await
        }
    });
    let mut server = WebSocketStream::from_raw_socket(server_stream, Role::Server, None).await;
    timeout(Duration::from_secs(3), async {
        for _ in 0..MAX_PENDING_CALLBACKS {
            server.send(chatbot()).await.unwrap();
            callbacks.entered.notified().await;
        }
        server.send(chatbot()).await.unwrap();
        assert_ack(
            &mut server,
            "chatbot-stream-id",
            503,
            "",
            json!({"response":"DingTalk callback capacity exhausted"}),
        )
        .await;
        server
            .send(frame("SYSTEM", "ping", "ping-id", json!({})))
            .await
            .unwrap();
        assert_ack(&mut server, "ping-id", 200, "OK", json!({})).await;
        callbacks.release.notify_one();
        assert_ack(
            &mut server,
            "chatbot-stream-id",
            200,
            "",
            json!({"response":"OK"}),
        )
        .await;
        server.send(chatbot()).await.unwrap();
        callbacks.entered.notified().await;
    })
    .await
    .unwrap();
    worker.abort();
    assert!(worker.await.unwrap_err().is_cancelled());
}
