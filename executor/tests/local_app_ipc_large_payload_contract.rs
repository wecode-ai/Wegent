// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{future::Future, io::Read, pin::Pin};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use flate2::read::GzDecoder;
use serde_json::{json, Value};
use tokio::{
    io::{duplex, split, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    time::{timeout, Duration},
};
use wegent_executor::local::app_ipc::{AppIpcError, AppIpcServer, RuntimeWorkHandler};

#[tokio::test]
async fn app_ipc_returns_large_runtime_rpc_success_results_inline() {
    let server = AppIpcServer::new().with_runtime_work_handler(LargeRuntimeHandler {
        content: "large transcript ".repeat(50000),
    });

    let response = server
        .handle_line(
            &json!({
                "type": "request",
                "id": "req-large",
                "method": "runtime.tasks.transcript",
                "params": {"localTaskId": "large-1"}
            })
            .to_string(),
        )
        .await
        .expect("large runtime response should be returned");

    assert_eq!(response["type"], "response");
    assert_eq!(response["id"], "req-large");
    assert_eq!(response["ok"], true);
    assert_eq!(response["result"]["success"], true);
    assert_eq!(
        response["result"]["messages"][0]["content"],
        "large transcript ".repeat(50000)
    );

    for (repetitions, compressed) in [(8_000, false), (80_000, true)] {
        assert_wire_result("多行🙂\n\"引用\"\\path\n".repeat(repetitions), compressed).await;
    }
}

async fn assert_wire_result(content: String, compressed: bool) {
    assert_eq!(content.len() > 1024 * 1024, compressed);
    let server = AppIpcServer::new().with_runtime_work_handler(LargeRuntimeHandler {
        content: content.clone(),
    });
    let (client, executor) = duplex(128);
    let (executor_reader, executor_writer) = split(executor);
    let mut serving =
        tokio::spawn(async move { server.serve_io(executor_reader, executor_writer).await });
    let (reader, mut writer) = split(client);
    let mut reader = BufReader::new(reader);
    let received = timeout(Duration::from_secs(3), async {
        let mut ready = String::new();
        reader.read_line(&mut ready).await?;
        let request = json!({
            "type": "request",
            "id": "req-wire",
            "method": "runtime.tasks.transcript",
            "params": {"localTaskId": "large-wire"},
        });
        writer.write_all(request.to_string().as_bytes()).await?;
        writer.write_all(b"\n").await?;
        let mut response = String::new();
        reader.read_line(&mut response).await?;
        Ok::<_, std::io::Error>((ready, response))
    })
    .await;

    let shutdown = timeout(Duration::from_secs(1), writer.shutdown()).await;
    drop(writer);
    let joined = match timeout(Duration::from_secs(1), &mut serving).await {
        Ok(joined) => joined,
        Err(_) => {
            serving.abort();
            let _ = serving.await;
            panic!("wire server should stop after input closes");
        }
    };
    shutdown
        .expect("wire input shutdown deadline")
        .expect("wire input should close");
    joined
        .expect("wire server task should join")
        .expect("wire server should finish");
    let (ready, line) = received
        .expect("wire response deadline")
        .expect("wire response should arrive");
    let mut trailing = Vec::new();
    timeout(Duration::from_secs(1), reader.read_to_end(&mut trailing))
        .await
        .expect("wire output EOF deadline")
        .expect("wire output should close");
    assert!(
        trailing.is_empty(),
        "response must have only one framing LF"
    );
    assert_eq!(line.bytes().filter(|byte| *byte == b'\n').count(), 1);
    assert_eq!(
        serde_json::from_str::<Value>(&ready).unwrap()["event"],
        "executor.ready"
    );
    let response: Value = serde_json::from_str(&line).expect("valid UTF-8 JSON response");
    assert_eq!(response["type"], "response");
    assert_eq!(response["id"], "req-wire");
    assert_eq!(response["ok"], true);
    let result = if compressed {
        assert_eq!(
            response["result"]["__runtimeRpcEncoding"],
            "gzip+base64+json"
        );
        let gzip = BASE64_STANDARD
            .decode(response["result"]["payload"].as_str().unwrap())
            .unwrap();
        let mut raw = Vec::new();
        GzDecoder::new(gzip.as_slice())
            .read_to_end(&mut raw)
            .expect("valid gzip payload");
        assert_eq!(response["result"]["rawBytes"], raw.len());
        assert_eq!(response["result"]["compressedBytes"], gzip.len());
        serde_json::from_slice::<Value>(&raw).expect("valid decompressed JSON")
    } else {
        assert!(response["result"].get("__runtimeRpcEncoding").is_none());
        assert!(line.contains("多行🙂"));
        response["result"].clone()
    };
    assert_eq!(result["success"], true);
    assert_eq!(result["messages"][0]["content"], content);
}

struct LargeRuntimeHandler {
    content: String,
}

impl RuntimeWorkHandler for LargeRuntimeHandler {
    fn handle_runtime_rpc<'a>(
        &'a self,
        _data: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            Ok(json!({
                "success": true,
                "messages": [{
                    "id": "m1",
                    "role": "assistant",
                    "content": self.content
                }]
            }))
        })
    }
}
