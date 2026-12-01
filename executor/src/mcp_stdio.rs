// SPDX-License-Identifier: Apache-2.0

//! Shared cancellable stdio transport for executor-owned MCP servers.

use std::{collections::HashMap, future::Future};

use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt},
    task::{AbortHandle, JoinSet},
};

pub(crate) async fn serve<F, Fut>(
    input: impl AsyncBufRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
    handler: F,
) -> Result<(), String>
where
    F: Fn(Value) -> Fut,
    Fut: Future<Output = Option<Value>> + Send + 'static,
{
    let mut lines = input.lines();
    let mut pending = JoinSet::new();
    let mut cancellations: HashMap<String, AbortHandle> = HashMap::new();
    loop {
        let line = tokio::select! {
            line = lines.next_line() => match line.map_err(|error| error.to_string())? {
                Some(line) => line,
                None => break,
            },
            completed = pending.join_next_with_id(), if !pending.is_empty() => {
                match completed {
                    Some(Ok((task_id, (key, response)))) => {
                        if let Some(key) = key {
                            if !cancellations.get(&key).is_some_and(|handle| handle.id() == task_id) {
                                continue;
                            }
                            cancellations.remove(&key);
                        }
                        if let Some(response) = response {
                            write_response(&mut output, response).await?;
                        }
                    }
                    Some(Err(error)) if !error.is_cancelled() => return Err(error.to_string()),
                    _ => {},
                }
                continue;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        let request = match serde_json::from_str::<Value>(&line) {
            Ok(request) => request,
            Err(error) => {
                write_response(
                    &mut output,
                    error_response(Value::Null, -32700, error.to_string()),
                )
                .await?;
                continue;
            }
        };
        if request["method"] == "notifications/cancelled" {
            if let Some(id) = request.get("id") {
                write_response(
                    &mut output,
                    error_response(
                        id.clone(),
                        -32600,
                        "notifications/cancelled must not have an id",
                    ),
                )
                .await?;
            } else if let Some(id) = request.pointer("/params/requestId") {
                if let Some(handle) = cancellations.remove(&id.to_string()) {
                    handle.abort();
                }
            }
            continue;
        }
        let key = request.get("id").map(Value::to_string);
        if key
            .as_ref()
            .is_some_and(|key| cancellations.contains_key(key))
        {
            write_response(
                &mut output,
                error_response(request["id"].clone(), -32600, "Duplicate request id"),
            )
            .await?;
            continue;
        }
        let response = handler(request);
        let request_key = key.clone();
        let handle = pending.spawn(async move { (request_key, response.await) });
        if let Some(key) = key {
            cancellations.insert(key, handle);
        }
    }
    // EOF cancels in-flight requests and releases their owned plugin processes.
    pending.shutdown().await;
    Ok(())
}

async fn write_response(
    output: &mut (impl AsyncWrite + Unpin),
    response: Value,
) -> Result<(), String> {
    let mut encoded = serde_json::to_vec(&response).map_err(|error| error.to_string())?;
    encoded.push(b'\n');
    output
        .write_all(&encoded)
        .await
        .map_err(|error| error.to_string())?;
    output.flush().await.map_err(|error| error.to_string())
}

pub(crate) fn error_response(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({"jsonrpc":"2.0", "id":id, "error":{"code":code, "message":message.into()}})
}
