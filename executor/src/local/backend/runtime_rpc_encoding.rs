// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::io::Write;
use std::sync::{Arc, Mutex};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use flate2::{write::GzEncoder, Compression};
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, value::RawValue, Value};
use wegent_execution_contracts::ipc::AppIpcRuntimeResult;

use crate::runtime_work::CONNECTION_EVENT_SUBSCRIPTIONS;

use crate::logging::{format_executor_log, write_executor_error_line, write_executor_log_line};

mod task_lists;
pub(super) use task_lists::TaskListTransfers;

// Base64 plus metadata fits below the 512 KiB compression threshold on both hops.
pub(crate) const CHUNK_BYTES: usize = 360 * 1024;

pub(crate) fn transfer_chunk(id: &str, offset: usize, total: usize, bytes: &[u8]) -> Value {
    let next = offset + bytes.len();
    json!({
        "snapshotId": id,
        "encoding": RUNTIME_RPC_COMPRESSED_ENCODING,
        "offset": offset,
        "nextOffset": if next < total { Some(next) } else { None },
        "totalBytes": total,
        "payload": BASE64_STANDARD.encode(bytes),
    })
}

const RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES: usize = 512 * 1024;
const APP_IPC_COMPRESSION_THRESHOLD_BYTES: usize = 1024 * 1024;
const RUNTIME_RPC_MAX_ENCODED_BYTES: usize = 980_000;
const APP_IPC_MAX_ENCODED_BYTES: usize = 15 * 1024 * 1024;
const RUNTIME_RPC_COMPRESSED_ENCODING: &str = "gzip+base64+json";
const TASK_LIST_ENCODING_CACHE_MAX_BYTES: usize = 4 * 1024 * 1024;

pub(crate) type TaskListConnectionEvents = Vec<(usize, usize, Arc<Value>)>;

#[derive(Default)]
pub(crate) struct TaskListEncoder {
    cached: Mutex<Option<Arc<EncodedTaskList>>>,
}

struct EncodedTaskList {
    projection: Value,
    events: TaskListConnectionEvents,
    encoding: Arc<RawValue>,
}

impl TaskListEncoder {
    pub(crate) fn encode(
        &self,
        projection: Value,
        events: TaskListConnectionEvents,
    ) -> serde_json::Result<AppIpcRuntimeResult> {
        let cached = self.cached.lock().unwrap().clone();
        if let Some(entry) = cached {
            if entry.events.len() == events.len()
                && entry.events.iter().zip(&events).all(|(previous, current)| {
                    previous.0 == current.0
                        && previous.1 == current.1
                        && Arc::ptr_eq(&previous.2, &current.2)
                })
                && same_json_result(&entry.projection, &projection)
            {
                return Ok(AppIpcRuntimeResult::Serialized(Arc::clone(&entry.encoding)));
            }
        }

        let raw = serialize_task_list(&projection, &events)?;
        let raw_size = raw.get().len();
        if raw_size <= APP_IPC_COMPRESSION_THRESHOLD_BYTES {
            return Ok(AppIpcRuntimeResult::Serialized(raw.into()));
        }
        let envelope = compressed_response(
            "app IPC",
            "runtime.tasks.list",
            raw.get().as_bytes(),
            APP_IPC_MAX_ENCODED_BYTES,
            "app_ipc",
            None,
            None,
        );
        let encoding: Arc<RawValue> = serde_json::value::to_raw_value(&envelope)?.into();
        if raw_size <= TASK_LIST_ENCODING_CACHE_MAX_BYTES
            && envelope.get("__runtimeRpcEncoding").is_some()
        {
            let entry = Arc::new(EncodedTaskList {
                projection,
                events,
                encoding: Arc::clone(&encoding),
            });
            let replaced = self.cached.lock().unwrap().replace(entry);
            drop(replaced);
        }
        Ok(AppIpcRuntimeResult::Serialized(encoding))
    }
}

// Only the objects on the history path need an overlay. All other values,
// including the event histories, are serialized directly from the projection.
fn serialize_task_list(
    projection: &Value,
    events: &[(usize, usize, Arc<Value>)],
) -> serde_json::Result<Box<RawValue>> {
    if events.is_empty() {
        return serde_json::value::to_raw_value(projection);
    }

    // The task projection collects events in workspace and task display order.
    let mut remaining = events;
    let workspaces: Vec<_> = projection["workspaces"]
        .as_array()
        .expect("task inventory workspaces")
        .iter()
        .enumerate()
        .map(|(workspace_index, workspace)| {
            let count = remaining.partition_point(|event| event.0 == workspace_index);
            let (mut workspace_events, rest) = remaining.split_at(count);
            remaining = rest;
            if workspace_events.is_empty() {
                return WithField::Unchanged(workspace);
            }

            let tasks: Vec<_> = workspace["tasks"]
                .as_array()
                .expect("task inventory tasks")
                .iter()
                .enumerate()
                .map(|(task_index, task)| {
                    let count = workspace_events.partition_point(|event| event.1 == task_index);
                    let (task_events, rest) = workspace_events.split_at(count);
                    workspace_events = rest;
                    let Some((_, _, history)) = task_events.last() else {
                        return WithField::Unchanged(task);
                    };
                    WithField::Replaced(
                        task,
                        "runtimeHandle",
                        WithField::Replaced(
                            &task["runtimeHandle"],
                            CONNECTION_EVENT_SUBSCRIPTIONS,
                            history.as_ref(),
                        ),
                    )
                })
                .collect();
            debug_assert!(workspace_events.is_empty());
            WithField::Replaced(workspace, "tasks", tasks)
        })
        .collect();
    debug_assert!(remaining.is_empty());

    serde_json::value::to_raw_value(&WithField::Replaced(projection, "workspaces", workspaces))
}

enum WithField<'a, T> {
    Unchanged(&'a Value),
    Replaced(&'a Value, &'static str, T),
}

impl<T: Serialize> Serialize for WithField<'_, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let (object, field, replacement) = match self {
            Self::Unchanged(value) => return value.serialize(serializer),
            Self::Replaced(object, field, replacement) => (object, field, replacement),
        };

        let fields = object.as_object();
        let existing = fields.is_some_and(|fields| fields.contains_key(*field));
        let mut map = serializer.serialize_map(Some(
            fields.map_or(0, |fields| fields.len()) + usize::from(!existing),
        ))?;
        for (key, value) in fields.into_iter().flatten() {
            if key == field {
                map.serialize_entry(key, replacement)?;
            } else {
                map.serialize_entry(key, value)?;
            }
        }
        if !existing {
            map.serialize_entry(field, replacement)?;
        }
        map.end()
    }
}

const PLUGIN_IMAGE: &str = "runtime.composer.plugin_image.read";

pub(super) struct SocketResponseEncoder<'a> {
    method: &'a str,
    icon_slot: Option<tokio::sync::SemaphorePermit<'static>>,
}

impl<'a> SocketResponseEncoder<'a> {
    pub(super) async fn acquire(method: &'a str) -> Result<Self, tokio::sync::AcquireError> {
        // Bound the full read, including the original 2 MiB file and its base64 copy.
        static ICONS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        let icon_slot = if method == PLUGIN_IMAGE {
            Some(ICONS.acquire().await?)
        } else {
            None
        };
        Ok(Self { method, icon_slot })
    }

    pub(super) async fn encode(
        self,
        response: Value,
        transfer: Option<&TaskListTransfers>,
    ) -> Value {
        if let Some(permit) = self.icon_slot {
            if response["bytesBase64"]
                .as_str()
                .is_some_and(|s| s.len() > RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES)
            {
                return tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    encode_runtime_rpc_response(PLUGIN_IMAGE, response, None)
                })
                .await
                .unwrap_or_else(|_| {
                    encoding_error_response(
                        "plugin_image_read_failed",
                        "Plugin image is unavailable",
                    )
                });
            }
        }
        encode_runtime_rpc_response(self.method, response, transfer)
    }
}

fn plugin_icon_preview(response: &Value) -> Result<Option<Value>, ()> {
    use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
    use std::io::Cursor;

    let format = match response["mimeType"].as_str() {
        Some("image/png") => ImageFormat::Png,
        Some("image/jpeg") => ImageFormat::Jpeg,
        Some("image/bmp") => ImageFormat::Bmp,
        _ => return Ok(None),
    };
    let bytes = BASE64_STANDARD
        .decode(response["bytesBase64"].as_str().ok_or(())?)
        .map_err(|_| ())?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(32 * 1024 * 1024);
    let image = if format == ImageFormat::Png {
        let decoder =
            image::codecs::png::PngDecoder::with_limits(Cursor::new(bytes), limits.clone())
                .map_err(|_| ())?;
        if decoder.is_apng().map_err(|_| ())? {
            return Ok(None);
        }
        limits.reserve(decoder.total_bytes()).map_err(|_| ())?;
        DynamicImage::from_decoder(decoder).map_err(|_| ())?
    } else {
        let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
        reader.limits(limits);
        reader.decode().map_err(|_| ())?
    };
    let mut png = Cursor::new(Vec::new());
    image
        .thumbnail(256, 256)
        .into_rgba8()
        .write_to(&mut png, ImageFormat::Png)
        .map_err(|_| ())?;
    // A 256 px RGBA8 icon fits the uncompressed socket budget including base64.
    let data = BASE64_STANDARD.encode(png.into_inner());
    if data.len() + 64 > RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES {
        return Err(());
    }
    Ok(Some(json!({"mimeType":"image/png","bytesBase64":data})))
}

fn encode_runtime_rpc_response(
    method: &str,
    response: Value,
    transfer: Option<&TaskListTransfers>,
) -> Value {
    encode_json_response(
        "runtime:rpc",
        method,
        response,
        RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES,
        RUNTIME_RPC_MAX_ENCODED_BYTES,
        "runtime_rpc",
        transfer,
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
        None,
    )
}

fn encode_json_response(
    log_prefix: &str,
    method: &str,
    response: Value,
    compression_threshold_bytes: usize,
    max_encoded_bytes: usize,
    error_prefix: &str,
    transfer: Option<&TaskListTransfers>,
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

    let icon = (method == PLUGIN_IMAGE && error_prefix == "runtime_rpc").then_some(&response);
    compressed_response(
        log_prefix,
        method,
        &raw,
        max_encoded_bytes,
        error_prefix,
        icon,
        transfer,
    )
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
    let raw = serde_json::value::to_raw_value(&result)?;
    let compressed;
    let result = if raw.get().len() > APP_IPC_COMPRESSION_THRESHOLD_BYTES {
        compressed = serde_json::value::to_raw_value(&compressed_response(
            "app IPC",
            method,
            raw.get().as_bytes(),
            APP_IPC_MAX_ENCODED_BYTES,
            "app_ipc",
            None,
            None,
        ))?;
        compressed.as_ref()
    } else {
        raw.as_ref()
    };
    serialize_app_ipc_raw_response(response, result)
}

pub(crate) fn serialize_app_ipc_raw_response(
    header: &Value,
    result: &RawValue,
) -> serde_json::Result<Vec<u8>> {
    #[derive(serde::Serialize)]
    struct WireResponse<'a> {
        #[serde(flatten)]
        header: &'a Value,
        result: &'a RawValue,
    }
    let request_id_size = header["id"].as_str().map_or(0, str::len);
    let mut bytes = Vec::with_capacity(result.get().len() + request_id_size + 128);
    serde_json::to_writer(&mut bytes, &WireResponse { header, result })?;
    Ok(bytes)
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

fn compressed_response(
    log_prefix: &str,
    method: &str,
    raw: &[u8],
    max_encoded_bytes: usize,
    error_prefix: &str,
    icon: Option<&Value>,
    transfer: Option<&TaskListTransfers>,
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
        // Only replace an icon that cannot otherwise cross the socket.
        if let Some(icon) = icon {
            match plugin_icon_preview(icon) {
                Ok(Some(preview)) => return preview,
                Ok(None) => {}
                Err(_) => {
                    return encoding_error_response(
                        "plugin_image_read_failed",
                        "Plugin image is unavailable",
                    )
                }
            }
        }
        if let Some(store) = transfer.filter(|_| raw.len() <= 64 * 1024 * 1024) {
            return store.start(compressed);
        }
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

    fn decode_test_payload(encoded: &Value) -> Value {
        let compressed = BASE64_STANDARD
            .decode(encoded["payload"].as_str().expect("compressed payload"))
            .expect("valid base64");
        let mut decoder = GzDecoder::new(compressed.as_slice());
        let mut raw = Vec::new();
        decoder.read_to_end(&mut raw).expect("valid gzip");

        serde_json::from_slice::<Value>(&raw).expect("valid JSON")
    }

    #[test]
    fn task_inventory_reuses_unchanged_history_and_preserves_updated_results() {
        let encoder = TaskListEncoder::default();
        let projection = json!({
            "success": true,
            "workspaces": [{"tasks":[{"taskId":"one","runtimeHandle":{}},{"taskId":"two","runtimeHandle":{}}]}]
        });
        let history = Arc::new(json!([{"id":"event","text":"a".repeat(1024 * 1024)}]));
        let fields = vec![(0, 0, Arc::clone(&history))];
        let AppIpcRuntimeResult::Serialized(first) =
            encoder.encode(projection.clone(), fields.clone()).unwrap()
        else {
            panic!("expected serialized inventory");
        };
        let cached = encoder.cached.lock().unwrap().clone().unwrap();
        let AppIpcRuntimeResult::Serialized(repeated) =
            encoder.encode(projection.clone(), fields).unwrap()
        else {
            panic!("expected cached inventory");
        };
        assert!(Arc::ptr_eq(&first, &repeated));
        assert!(Arc::ptr_eq(
            &cached,
            encoder.cached.lock().unwrap().as_ref().unwrap()
        ));

        let changed = vec![(0, 1, history)];
        let AppIpcRuntimeResult::Serialized(next) = encoder.encode(projection, changed).unwrap()
        else {
            panic!("expected updated inventory");
        };
        assert!(!Arc::ptr_eq(&first, &next));
        let decoded = decode_test_payload(&serde_json::from_str(next.get()).unwrap());
        assert!(decoded["workspaces"][0]["tasks"][0]["runtimeHandle"]
            .get(CONNECTION_EVENT_SUBSCRIPTIONS)
            .is_none());
        assert_eq!(
            decoded["workspaces"][0]["tasks"][1]["runtimeHandle"][CONNECTION_EVENT_SUBSCRIPTIONS]
                [0]["id"],
            "event"
        );
    }

    #[test]
    fn task_history_encoding_preserves_workspace_and_field_order() {
        let first = Arc::new(json!([{"message": "正在运行🙂"}]));
        let last = Arc::new(json!([{"message": "完成"}]));
        let events = vec![(0, 1, Arc::clone(&first)), (2, 0, Arc::clone(&last))];
        let projection = json!({
            "success": true,
            "workspaces": [
                {"name": "first", "tasks": [{}, {"runtimeHandle": {
                    "id": "first",
                    "connectionEventSubscriptions": [],
                    "status": "running"
                }}]},
                {"name": "untouched", "tasks": [{}]},
                {"name": "last", "tasks": [{"runtimeHandle": null}]}
            ],
            "total": 3
        });
        let mut expected = projection.clone();
        expected["workspaces"][0]["tasks"][1]["runtimeHandle"][CONNECTION_EVENT_SUBSCRIPTIONS] =
            (*first).clone();
        expected["workspaces"][2]["tasks"][0]["runtimeHandle"][CONNECTION_EVENT_SUBSCRIPTIONS] =
            (*last).clone();

        let encoded = serialize_task_list(&projection, &events).unwrap();
        assert_eq!(encoded.get(), serde_json::to_string(&expected).unwrap());
    }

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

        let encoded =
            encode_runtime_rpc_response("runtime.tasks.transcript", response.clone(), None);
        assert_eq!(decode_test_payload(&encoded), response);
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

        let encoded = encode_runtime_rpc_response("runtime.tasks.transcript", response, None);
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

    #[tokio::test]
    async fn remote_composer_icon_fits_socket_budget_without_changing_local_image() {
        let pixels = deterministic_bytes(512 * 512 * 4);
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_raw(512, 512, pixels)
            .unwrap()
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let response =
            json!({"mimeType":"image/png","bytesBase64":BASE64_STANDARD.encode(png.into_inner())});
        assert_eq!(
            decode_test_payload(&encode_app_ipc_response(PLUGIN_IMAGE, response.clone())),
            response
        );
        let icon = SocketResponseEncoder::acquire(PLUGIN_IMAGE)
            .await
            .unwrap()
            .encode(response, None)
            .await;
        assert_eq!(icon["mimeType"], "image/png");
        assert!(serde_json::to_vec(&icon).unwrap().len() < RUNTIME_RPC_MAX_ENCODED_BYTES);
        let bytes = BASE64_STANDARD
            .decode(icon["bytesBase64"].as_str().unwrap())
            .unwrap();
        let image = image::load_from_memory(&bytes).unwrap();
        assert_eq!((image.width(), image.height()), (256, 256));
        assert_eq!(
            SocketResponseEncoder::acquire(PLUGIN_IMAGE)
                .await
                .unwrap()
                .encode(icon.clone(), None)
                .await,
            icon
        );
    }

    #[test]
    fn rejects_compressed_envelopes_that_still_exceed_socket_budget() {
        let response = json!({
            "success": true,
            "payload": BASE64_STANDARD.encode(deterministic_bytes(
                RUNTIME_RPC_MAX_ENCODED_BYTES
            )),
        });

        let encoded = encode_runtime_rpc_response("runtime.tasks.transcript", response, None);

        assert_eq!(encoded["success"], false);
        assert_eq!(encoded["code"], "runtime_rpc_response_too_large");
        assert!(serde_json::to_vec(&encoded).unwrap().len() < 1_000_000);
    }

    #[tokio::test]
    async fn large_task_list_is_one_immutable_connection_scoped_snapshot() {
        let transfers = TaskListTransfers::default();
        let response = json!({
            "success": true,
            "workspaces": [{"tasks": [{"title": BASE64_STANDARD.encode(
                deterministic_bytes(RUNTIME_RPC_MAX_ENCODED_BYTES)
            )}]}],
        });
        let list = "runtime.tasks.list";
        assert_eq!(
            encode_runtime_rpc_response(list, response.clone(), None)["code"],
            "runtime_rpc_response_too_large"
        );
        let mut page = encode_runtime_rpc_response(list, response.clone(), Some(&transfers));
        let id = page["transfer"]["snapshotId"].clone();
        let abandoned = encode_runtime_rpc_response(list, response.clone(), Some(&transfers));
        let release = json!({
            "snapshotId": abandoned["transfer"]["snapshotId"],
            "release": true
        });
        assert_eq!(transfers.resume(&release)["released"], true);
        assert_eq!(transfers.resume(&release)["released"], false);
        let mut compressed = Vec::new();
        loop {
            assert!(
                serde_json::to_vec(&page).unwrap().len() < RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES
            );
            assert_eq!(page["taskListProtocolVersion"], 1);
            let transfer = &page["transfer"];
            assert_eq!(transfer["offset"], compressed.len());
            assert_eq!(transfer["snapshotId"], id);
            compressed.extend(
                BASE64_STANDARD
                    .decode(transfer["payload"].as_str().unwrap())
                    .unwrap(),
            );
            let cursor = json!({"snapshotId":id, "offset":compressed.len()});
            if transfer["nextOffset"].is_null() {
                assert_eq!(transfer["totalBytes"], compressed.len());
                assert_eq!(transfers.resume(&cursor)["code"], "task_list_expired");
                break;
            }
            assert_eq!(
                TaskListTransfers::default().resume(&cursor)["code"],
                "task_list_expired"
            );
            assert_eq!(
                transfers.resume(&json!({"snapshotId":id,"offset":1}))["code"],
                "bad_request"
            );
            page = transfers.resume(&cursor);
        }
        let decoded: Value = serde_json::from_reader(GzDecoder::new(&compressed[..])).unwrap();
        assert_eq!(decoded, response);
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
