// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use brz_redis::{
    RedisServiceOptions, Value as RedisValue,
    resp::{ParseResult, parse_reply},
};
use bytes::{Buf, BytesMut};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::{mpsc, oneshot},
    time::timeout,
};

use super::*;

type Publication = (Value, oneshot::Sender<()>);

async fn publisher() -> (RedisService, mpsc::UnboundedReceiver<Publication>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let (publish, publications) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut input = BytesMut::new();
        loop {
            let ParseResult::Complete { value, consumed } =
                parse_reply(&input.clone().freeze()).unwrap()
            else {
                if socket.read_buf(&mut input).await.unwrap() == 0 {
                    break;
                }
                continue;
            };
            input.advance(consumed);
            let RedisValue::Array(args) = value else {
                panic!("expected Redis command");
            };
            let Some(RedisValue::BulkString(command)) = args.first() else {
                panic!("expected Redis command name");
            };
            let reply = match command.as_ref() {
                b"PING" => b"+PONG\r\n".as_slice(),
                b"PUBLISH" => {
                    let RedisValue::BulkString(message) = &args[2] else {
                        panic!("expected publish payload");
                    };
                    let message = serde_json::from_slice(message).unwrap();
                    let (acknowledge, waiting) = oneshot::channel();
                    publish.send((message, acknowledge)).unwrap();
                    waiting.await.unwrap();
                    b":1\r\n".as_slice()
                }
                _ => b"+OK\r\n".as_slice(),
            };
            socket.write_all(reply).await.unwrap();
        }
    });
    let options = RedisServiceOptions::default().with_timeout(Duration::from_secs(15));
    let service = RedisService::single_with_options(address, options)
        .await
        .unwrap();
    (service, publications)
}

// brz-net registers the shared DNS resolver on the first caller's Tokio runtime.
// Neither publisher test may shut that runtime down while the other registers.
fn run_publisher_test(test: impl Future<Output = ()>) -> Result<(), tokio::time::error::Elapsed> {
    static RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .enable_all()
                .build()
                .unwrap()
        })
        .block_on(async { timeout(Duration::from_secs(5), test).await })
}

#[test]
fn assignment_fanout_preserves_payload_and_recipient_order() {
    run_publisher_test(async {
        let (redis, mut rx) = publisher().await;
        queue_item_changes(
            Some(redis),
            "issue",
            ChangeRecipients {
                project_id: "7".into(),
                version: 4,
                users: vec![15, 8],
            },
            "assignment",
        );
        for user in [15, 8] {
            let (message, acknowledge) = rx.recv().await.unwrap();
            assert_eq!(message["event"], LOOP_ITEM_CHANGED_EVENT);
            assert_eq!(message["room"], format!("wework-runtime:user:{user}"));
            assert_eq!(
                message["data"],
                json!([{"projectId": "7", "itemId": "issue", "version": 4, "reason": "assignment"}])
            );
            acknowledge.send(()).unwrap();
        }
    })
    .expect("assignment did not dispatch changes in the background");
}

#[test]
fn created_message_finishes_with_an_invalidation_reply_pending() {
    run_publisher_test(async {
        let (changes, mut changes_rx) = publisher().await;
        let (messages, mut messages_rx) = publisher().await;
        queue_item_changes(
            Some(changes),
            "item",
            ChangeRecipients {
                project_id: "7".into(),
                version: 3,
                users: vec![15, 8],
            },
            "project_chat",
        );
        let (first, release_first) = changes_rx.recv().await.unwrap();
        assert_eq!(first["event"], LOOP_ITEM_CHANGED_EVENT);
        assert_eq!(first["room"], "wework-runtime:user:15");
        assert_eq!(first["data"][0]["reason"], "project_chat");

        let view = json!({"projectId": "7", "taskId": "item", "messageId": "comment"});
        let mut writer = None;
        for _ in 0..2 {
            tokio::join!(publish_created_message(Some(&messages), &view), async {
                let (message, acknowledge) = messages_rx.recv().await.unwrap();
                assert_eq!(message["event"], PROJECT_CHAT_CREATED_EVENT);
                assert_eq!(message["room"], "wework-project-chat:task:7:item");
                assert_ne!(message["host_id"], first["host_id"]);
                assert_eq!(
                    writer.get_or_insert_with(|| message["host_id"].clone()),
                    &message["host_id"]
                );
                let delivery =
                    wegent_socket_adapter::redis_adapter::adapter_emit_job(message).unwrap();
                assert_eq!(delivery.args, vec![view.clone()]);
                acknowledge.send(()).unwrap();
            });
        }
        assert!(wegent_socket_adapter::redis_adapter::adapter_emit_job(first).is_none());
        release_first.send(()).unwrap();
        let (second, acknowledge) = changes_rx.recv().await.unwrap();
        assert_eq!(second["room"], "wework-runtime:user:8");
        acknowledge.send(()).unwrap();
    })
    .expect("created message is blocked by an invalidation reply");
}
