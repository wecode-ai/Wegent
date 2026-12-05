// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::io::Write;
use std::sync::{Arc, Mutex};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use flate2::{write::GzEncoder, Compression};
use serde_json::{json, value::RawValue, Value};

use crate::logging::{format_executor_log, write_executor_error_line, write_executor_log_line};

const RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES: usize = 512 * 1024;
const APP_IPC_COMPRESSION_THRESHOLD_BYTES: usize = 1024 * 1024;
const RUNTIME_RPC_MAX_ENCODED_BYTES: usize = 980_000;
const APP_IPC_MAX_ENCODED_BYTES: usize = 15 * 1024 * 1024;
const RUNTIME_RPC_COMPRESSED_ENCODING: &str = "gzip+base64+json";
const TASK_LIST_ENCODING_CACHE_MAX_BYTES: usize = 4 * 1024 * 1024;

static TASK_LIST_ENCODING_CACHE: Mutex<Option<Arc<TaskListEncoding>>> = Mutex::new(None);

struct TaskListEncoding {
    result: Value,
    compressed: Arc<RawValue>,
}

pub(super) fn encode_runtime_rpc_response(method: &str, response: Value) -> Value {
    encode_json_response(
        "runtime:rpc",
        method,
        response,
        RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES,
        RUNTIME_RPC_MAX_ENCODED_BYTES,
        "runtime_rpc",
    )
}

pub(crate) fn encode_app_ipc_response(method: &str, response: Value) -> Value {
    encode_json_response(
        "app IPC",
        method,
        response,
        APP_IPC_COMPRESSION_THRESHOLD_BYTES,
        APP_IPC_MAX_ENCODED_BYTES,
        "app_ipc",
    )
}

fn encode_json_response(
    log_prefix: &str,
    method: &str,
    response: Value,
    compression_threshold_bytes: usize,
    max_encoded_bytes: usize,
    error_prefix: &str,
) -> Value {
    let raw = match serde_json::to_vec(&response) {
        Ok(raw) => raw,
        Err(error) => {
            write_executor_error_line(&format_executor_log(
                &format!("{log_prefix} response serialization failed"),
                &[("method", method.to_owned()), ("error", error.to_string())],
            ));
            return encoding_error_response(
                &format!("{error_prefix}_response_encoding_failed"),
                "Response could not be encoded",
            );
        }
    };
    if raw.len() <= compression_threshold_bytes {
        return response;
    }

    compressed_response(log_prefix, method, &raw, max_encoded_bytes, error_prefix)
}

// The wire path already owns the serialized result. Keep those bytes for plain
// responses and replace them only when the result itself requires compression.
pub(crate) fn serialize_app_ipc_response(
    method: &str,
    response: &mut Value,
) -> serde_json::Result<Vec<u8>> {
    let Some(result) = response
        .as_object_mut()
        .and_then(|object| object.remove("result"))
    else {
        return serde_json::to_vec(response);
    };
    #[derive(serde::Serialize)]
    struct WireResponse<'a> {
        #[serde(flatten)]
        header: &'a Value,
        result: &'a RawValue,
    }

    if method == "runtime.tasks.list" {
        let cached = TASK_LIST_ENCODING_CACHE.lock().unwrap().clone();
        if let Some(cached) = cached.filter(|entry| same_json_result(&entry.result, &result)) {
            return serde_json::to_vec(&WireResponse {
                header: response,
                result: &cached.compressed,
            });
        }
    }
    let raw = serde_json::value::to_raw_value(&result)?;
    let compressed;
    let result = if raw.get().len() > APP_IPC_COMPRESSION_THRESHOLD_BYTES {
        compressed = compress_app_ipc_result(method, &raw, result)?;
        compressed.as_ref()
    } else {
        raw.as_ref()
    };
    serde_json::to_vec(&WireResponse {
        header: response,
        result,
    })
}

// Task list projections usually emit objects in the same order. Compare those
// entries directly instead of hashing every key in large nested event histories.
fn same_json_result(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Object(left), Value::Object(right)) => {
            if left.len() != right.len() {
                return false;
            }
            for ((left_key, left_value), (right_key, right_value)) in left.iter().zip(right) {
                if left_key != right_key {
                    return left == right;
                }
                if !same_json_result(left_value, right_value) {
                    return false;
                }
            }
            true
        }
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| same_json_result(left, right))
        }
        _ => left == right,
    }
}

fn compress_app_ipc_result(
    method: &str,
    raw: &RawValue,
    result: Value,
) -> serde_json::Result<Arc<RawValue>> {
    let cacheable =
        method == "runtime.tasks.list" && raw.get().len() <= TASK_LIST_ENCODING_CACHE_MAX_BYTES;
    let envelope = compressed_response(
        "app IPC",
        method,
        raw.get().as_bytes(),
        APP_IPC_MAX_ENCODED_BYTES,
        "app_ipc",
    );
    let encoded: Arc<RawValue> = serde_json::value::to_raw_value(&envelope)?.into();

    // Compare the current result before serializing it. Array ordering and all
    // response values still participate in the comparison.
    if cacheable && envelope.get("__runtimeRpcEncoding").is_some() {
        let entry = Arc::new(TaskListEncoding {
            result,
            compressed: Arc::clone(&encoded),
        });
        let previous = TASK_LIST_ENCODING_CACHE.lock().unwrap().replace(entry);
        drop(previous);
    }
    Ok(encoded)
}

fn compressed_response(
    log_prefix: &str,
    method: &str,
    raw: &[u8],
    max_encoded_bytes: usize,
    error_prefix: &str,
) -> Value {
    // Task inventories are frequently refreshed over the local pipe. Below
    // half the wire limit their uncompressed size leaves room for base64 and
    // deflate framing even when the fast compressor finds no matches.
    let compression = if log_prefix == "app IPC"
        && method == "runtime.tasks.list"
        && raw.len() <= max_encoded_bytes / 2
    {
        Compression::fast()
    } else {
        Compression::default()
    };
    let compressed = match gzip(raw, compression) {
        Ok(compressed) => compressed,
        Err(error) => {
            write_executor_error_line(&format_executor_log(
                &format!("{log_prefix} response compression failed"),
                &[
                    ("method", method.to_owned()),
                    ("raw_bytes", raw.len().to_string()),
                    ("error", error.to_string()),
                ],
            ));
            return encoding_error_response(
                &format!("{error_prefix}_response_encoding_failed"),
                "Response could not be encoded",
            );
        }
    };
    let mut envelope = json!({
        "__runtimeRpcEncoding": RUNTIME_RPC_COMPRESSED_ENCODING,
        "payload": "",
        "rawBytes": raw.len(),
        "compressedBytes": compressed.len(),
    });
    let envelope_bytes = serde_json::to_vec(&envelope)
        .ok()
        .and_then(|value| {
            value
                .len()
                .checked_add(base64::encoded_len(compressed.len(), true)?)
        })
        .unwrap_or(usize::MAX);

    if envelope_bytes > max_encoded_bytes {
        write_executor_error_line(&format_executor_log(
            &format!("{log_prefix} compressed response exceeds transport limit"),
            &[
                ("method", method.to_owned()),
                ("raw_bytes", raw.len().to_string()),
                ("compressed_bytes", compressed.len().to_string()),
                ("encoded_bytes", envelope_bytes.to_string()),
            ],
        ));
        return encoding_error_response(
            &format!("{error_prefix}_response_too_large"),
            "Response exceeded the transport payload limit",
        );
    }

    write_executor_log_line(&format_executor_log(
        &format!("{log_prefix} response compressed"),
        &[
            ("method", method.to_owned()),
            ("raw_bytes", raw.len().to_string()),
            ("compressed_bytes", compressed.len().to_string()),
            ("encoded_bytes", envelope_bytes.to_string()),
        ],
    ));
    envelope["payload"] = Value::String(BASE64_STANDARD.encode(&compressed));
    envelope
}

fn gzip(raw: &[u8], compression: Compression) -> Result<Vec<u8>, std::io::Error> {
    let mut encoder = GzEncoder::new(Vec::new(), compression);
    encoder.write_all(raw)?;
    encoder.finish()
}

fn encoding_error_response(code: &str, message: &str) -> Value {
    json!({
        "success": false,
        "code": code,
        "error": message,
    })
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use flate2::read::GzDecoder;

    use super::*;

    #[test]
    fn task_list_comparison_matches_json_equality_for_nested_order_changes() {
        let initial: Value =
            serde_json::from_str(r#"[{"event":{"id":"a","status":"done"},"rank":1}]"#).unwrap();
        let reordered: Value =
            serde_json::from_str(r#"[{"rank":1,"event":{"status":"done","id":"a"}}]"#).unwrap();
        assert!(same_json_result(&initial, &reordered));

        let mut changed = reordered;
        changed[0]["event"]["status"] = json!("failed");
        assert!(!same_json_result(&initial, &changed));
    }

    #[test]
    fn socket_encoding_preserves_the_result_compression_boundary() {
        // Two JSON quotes also count towards the payload threshold. Repeated
        // results keep their request IDs, and equal-length changes stay fresh.
        let method = "runtime.tasks.list";
        let limit = APP_IPC_COMPRESSION_THRESHOLD_BYTES - 2;
        for (index, (length, content)) in [
            (limit, "a"),
            (limit + 1, "a"),
            (limit + 1, "a"),
            (limit + 1, "b"),
        ]
        .into_iter()
        .enumerate()
        {
            let result = Value::String(content.repeat(length));
            let expected = encode_app_ipc_response(method, result.clone());
            let mut response = json!({
                "id": format!("quoted\"id-{index}"),
                "type": "response",
                "ok": true,
                "result": result,
            });
            let bytes = serialize_app_ipc_response(method, &mut response).unwrap();
            response["result"] = expected;
            assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), response);
        }
    }

    #[test]
    fn compresses_large_unicode_responses_losslessly() {
        let response = json!({
            "success": true,
            "messages": [{
                "id": "message-1",
                "content": "长历史🙂".repeat(100_000),
            }],
        });

        let encoded = encode_runtime_rpc_response("runtime.tasks.transcript", response.clone());
        let compressed = BASE64_STANDARD
            .decode(encoded["payload"].as_str().expect("compressed payload"))
            .expect("valid base64");
        let mut decoder = GzDecoder::new(compressed.as_slice());
        let mut raw = Vec::new();
        decoder.read_to_end(&mut raw).expect("valid gzip");

        assert_eq!(
            serde_json::from_slice::<Value>(&raw).expect("valid JSON"),
            response
        );
        assert_eq!(
            encoded["__runtimeRpcEncoding"],
            RUNTIME_RPC_COMPRESSED_ENCODING
        );
        assert_eq!(
            encoded["rawBytes"].as_u64(),
            Some(serde_json::to_vec(&response).unwrap().len() as u64)
        );
        assert!(serde_json::to_vec(&encoded).unwrap().len() < RUNTIME_RPC_MAX_ENCODED_BYTES);
    }

    #[test]
    fn accepts_compressed_envelopes_near_the_socket_budget() {
        let response = json!({
            "success": true,
            "payload": BASE64_STANDARD.encode(deterministic_bytes(715_000)),
        });

        let encoded = encode_runtime_rpc_response("runtime.tasks.transcript", response);
        let encoded_bytes = serde_json::to_vec(&encoded).unwrap().len();

        assert_eq!(
            encoded["__runtimeRpcEncoding"],
            RUNTIME_RPC_COMPRESSED_ENCODING
        );
        assert!(encoded_bytes > 900_000);
        assert!(encoded_bytes < RUNTIME_RPC_MAX_ENCODED_BYTES);
    }

    #[test]
    fn app_ipc_accepts_compressed_responses_larger_than_socket_io_budget() {
        let response = json!({"items": vec!["plugin metadata"; 200_000]});
        let encoded = encode_app_ipc_response("plugin/list", response);

        assert_eq!(
            encoded["__runtimeRpcEncoding"],
            RUNTIME_RPC_COMPRESSED_ENCODING
        );
        assert!(encoded["rawBytes"].as_u64().unwrap() > 980_000);
        assert!(encoded["payload"].as_str().unwrap().len() < APP_IPC_MAX_ENCODED_BYTES);
    }

    #[test]
    fn rejects_compressed_envelopes_that_still_exceed_socket_budget() {
        let response = json!({
            "success": true,
            "payload": BASE64_STANDARD.encode(deterministic_bytes(
                RUNTIME_RPC_MAX_ENCODED_BYTES
            )),
        });

        let encoded = encode_runtime_rpc_response("runtime.tasks.transcript", response);

        assert_eq!(encoded["success"], false);
        assert_eq!(encoded["code"], "runtime_rpc_response_too_large");
        assert!(serde_json::to_vec(&encoded).unwrap().len() < 1_000_000);
    }

    fn deterministic_bytes(length: usize) -> Vec<u8> {
        let mut state = 0x9e3779b97f4a7c15_u64;
        (0..length)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state as u8
            })
            .collect()
    }
}
