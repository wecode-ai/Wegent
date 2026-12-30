// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `RuntimeTranscriptChunkResponse` and the v2 `gzip+base64+json` snapshot
//! assembly for `POST /api/runtime-work/transcript`.
//!
//! Mirrors `app.schemas.runtime_transcript_transport`,
//! `app.services.runtime_transcript_reader`: the device returns immutable
//! snapshot chunks that a legacy HTTP caller assembles, verifies by SHA-256,
//! decompresses, and restores from the shared string pool before the canonical
//! response model validation.

use std::collections::HashMap;
use std::io::Read as _;

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest as _, Sha256};

use crate::runtime_work_transcript_request::TRANSCRIPT_CHUNK_BYTES;
use crate::runtime_work_transcript_response::RuntimeTranscriptResponse;

/// `MAX_TRANSCRIPT_BYTES`: bound on encoded, decompressed, and restored data.
pub(crate) const MAX_TRANSCRIPT_BYTES: usize = 64 * 1024 * 1024;
/// `RuntimeTranscriptTransferChunk.encoding` literal.
const TRANSFER_ENCODING: &str = "gzip+base64+json";
/// The maximum base64 length of one chunk (`TRANSCRIPT_CHUNK_BYTES * 4 // 3`).
const MAX_CHUNK_PAYLOAD: i64 = TRANSCRIPT_CHUNK_BYTES * 4 / 3;

/// `RuntimeTranscriptChunkResponse`.
#[derive(Debug, Serialize)]
pub(crate) struct RuntimeTranscriptChunkResponse {
    success: bool,
    #[serde(rename = "transcriptProtocolVersion")]
    transcript_protocol_version: i64,
    transfer: RuntimeTranscriptTransferChunk,
}

/// `RuntimeTranscriptTransferChunk`.
#[derive(Debug, Serialize)]
pub(crate) struct RuntimeTranscriptTransferChunk {
    #[serde(rename = "snapshotId")]
    pub(crate) snapshot_id: String,
    encoding: String,
    pub(crate) offset: i64,
    #[serde(rename = "nextOffset")]
    pub(crate) next_offset: Option<i64>,
    #[serde(rename = "totalBytes")]
    pub(crate) total_bytes: i64,
    payload: String,
}

impl RuntimeTranscriptTransferChunk {
    /// The base64 chunk body the assembler decodes.
    pub(crate) fn payload(&self) -> &str {
        &self.payload
    }
}

impl RuntimeTranscriptChunkResponse {
    /// `RuntimeTranscriptChunkResponse.model_validate`.
    pub(crate) fn from_value(value: &Value) -> Result<Self, ()> {
        let object = value.as_object().ok_or(())?;
        if object.get("success") != Some(&Value::Bool(true)) {
            return Err(());
        }
        let protocol = object
            .get("transcriptProtocolVersion")
            .and_then(Value::as_i64)
            .ok_or(())?;
        if protocol != 2 {
            return Err(());
        }
        let transfer = object
            .get("transfer")
            .and_then(Value::as_object)
            .ok_or(())?;
        let snapshot_id = transfer
            .get("snapshotId")
            .and_then(Value::as_str)
            .filter(|id| is_snapshot_id(id))
            .ok_or(())?;
        let encoding = transfer.get("encoding").and_then(Value::as_str).ok_or(())?;
        if encoding != TRANSFER_ENCODING {
            return Err(());
        }
        let offset = transfer
            .get("offset")
            .and_then(Value::as_i64)
            .filter(|offset| *offset >= 0 && *offset % TRANSCRIPT_CHUNK_BYTES == 0)
            .ok_or(())?;
        // `nextOffset` is a required nullable field (`gt=0` when present).
        let next_offset = transfer.get("nextOffset").ok_or(())?;
        let next_offset = match next_offset {
            Value::Null => None,
            Value::Number(number) => Some(number.as_i64().filter(|value| *value > 0).ok_or(())?),
            _ => return Err(()),
        };
        let total_bytes = transfer
            .get("totalBytes")
            .and_then(Value::as_i64)
            .filter(|total| *total > 0)
            .ok_or(())?;
        let payload = transfer.get("payload").and_then(Value::as_str).ok_or(())?;
        let payload_len = i64::try_from(payload.len()).map_err(|_| ())?;
        if payload_len == 0 || payload_len > MAX_CHUNK_PAYLOAD {
            return Err(());
        }
        if offset >= total_bytes {
            return Err(());
        }
        if let Some(next) = next_offset
            && !(offset < next && next < total_bytes)
        {
            return Err(());
        }
        Ok(Self {
            success: true,
            transcript_protocol_version: 2,
            transfer: RuntimeTranscriptTransferChunk {
                snapshot_id: snapshot_id.to_string(),
                encoding: encoding.to_string(),
                offset,
                next_offset,
                total_bytes,
                payload: payload.to_string(),
            },
        })
    }

    pub(crate) fn transfer(&self) -> &RuntimeTranscriptTransferChunk {
        &self.transfer
    }
}

/// The two response shapes `get_runtime_transcript` may return.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(crate) enum TranscriptPacket {
    Chunk(RuntimeTranscriptChunkResponse),
    Canonical(Box<RuntimeTranscriptResponse>),
}

/// Parse one authorized executor packet: a v2 chunk envelope when the executor
/// tagged it, otherwise the canonical transcript response.
pub(crate) fn transcript_packet_from_value(value: &Value) -> Result<TranscriptPacket, ()> {
    if value.get("transcriptProtocolVersion").is_some() {
        return RuntimeTranscriptChunkResponse::from_value(value).map(TranscriptPacket::Chunk);
    }
    RuntimeTranscriptResponse::from_value(value)
        .map(Box::new)
        .map(TranscriptPacket::Canonical)
}

fn is_snapshot_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// `_decode_chunk`: strict base64 with a nonempty per-packet byte bound.
pub(crate) fn decode_chunk(payload: &str) -> Result<Vec<u8>, &'static str> {
    use base64::Engine as _;
    let chunk = base64::engine::general_purpose::STANDARD
        .decode(payload.as_bytes())
        .map_err(|_| "invalid_base64")?;
    let len = chunk.len();
    if len == 0 || len > TRANSCRIPT_CHUNK_BYTES as usize {
        return Err("invalid_chunk_size");
    }
    Ok(chunk)
}

/// `_unpack_transcript`: verify the snapshot digest, decode bounded gzip JSON,
/// restore the shared string pool, and validate the canonical response.
pub(crate) fn unpack_transcript(
    data: &[u8],
    snapshot: &str,
) -> Result<RuntimeTranscriptResponse, &'static str> {
    let digest: String = Sha256::digest(data)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if digest != snapshot {
        return Err("snapshot_digest_mismatch");
    }
    let mut decoded = Vec::new();
    let limit = u64::try_from(MAX_TRANSCRIPT_BYTES + 1).map_err(|_| "decoded_size_limit")?;
    flate2::read::MultiGzDecoder::new(data)
        .take(limit)
        .read_to_end(&mut decoded)
        .map_err(|_| "invalid_snapshot_encoding")?;
    if decoded.len() > MAX_TRANSCRIPT_BYTES {
        return Err("decoded_size_limit");
    }
    let packed: Value =
        serde_json::from_slice(&decoded).map_err(|_| "invalid_snapshot_encoding")?;
    let Some(packed) = packed.as_object() else {
        return Err("invalid_snapshot_structure");
    };
    let Some(transcript) = packed.get("transcript").and_then(Value::as_object) else {
        return Err("invalid_snapshot_structure");
    };
    let Some(strings) = packed.get("strings").and_then(Value::as_array) else {
        return Err("invalid_snapshot_structure");
    };
    let string_pool: Vec<&str> = strings
        .iter()
        .map(|value| value.as_str().ok_or("invalid_snapshot_structure"))
        .collect::<Result<_, _>>()?;
    let Some(references) = packed.get("references").and_then(Value::as_array) else {
        return Err("invalid_snapshot_structure");
    };
    let mut transcript = transcript.clone();
    validate_restored_size(&transcript, &string_pool, references)?;
    for reference in references {
        restore_reference(&mut transcript, &string_pool, reference)?;
    }
    RuntimeTranscriptResponse::from_value(&Value::Object(transcript))
        .map_err(|()| "invalid_transcript_response")
}

/// `_validate_restored_size`: bound the compact restored JSON before restore.
fn validate_restored_size(
    transcript: &serde_json::Map<String, Value>,
    strings: &[&str],
    references: &[Value],
) -> Result<(), &'static str> {
    let mut size = compact_json_len(&Value::Object(transcript.clone()))?;
    let mut string_sizes: HashMap<usize, usize> = HashMap::new();
    for reference in references {
        let (_, index) = reference_parts(reference, strings.len())?;
        let string_size = match string_sizes.get(&index) {
            Some(size) => *size,
            None => {
                let size = compact_json_len(&Value::String(strings[index].to_string()))?;
                string_sizes.insert(index, size);
                size
            }
        };
        // Every valid reference replaces one JSON `null`.
        size = size
            .saturating_add(string_size)
            .saturating_sub("null".len());
    }
    if size > MAX_TRANSCRIPT_BYTES {
        return Err("restored_size_limit");
    }
    Ok(())
}

fn compact_json_len(value: &Value) -> Result<usize, &'static str> {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .map_err(|_| "invalid_snapshot_encoding")
}

/// `_reference_parts`: validate a reference path and its typed string index.
fn reference_parts(
    reference: &Value,
    string_count: usize,
) -> Result<(Vec<Value>, usize), &'static str> {
    let Some(reference) = reference.as_object() else {
        return Err("invalid_string_reference");
    };
    let Some(path) = reference.get("path").and_then(Value::as_array) else {
        return Err("invalid_string_reference");
    };
    if path.is_empty() {
        return Err("invalid_string_reference");
    }
    let Some(index) = reference.get("index").and_then(Value::as_i64) else {
        return Err("invalid_string_reference");
    };
    let Ok(index) = usize::try_from(index) else {
        return Err("invalid_string_reference");
    };
    if index >= string_count {
        return Err("invalid_string_reference");
    }
    Ok((path.clone(), index))
}

/// `_restore_reference`: restore a string only into an existing empty slot.
fn restore_reference(
    transcript: &mut serde_json::Map<String, Value>,
    strings: &[&str],
    reference: &Value,
) -> Result<(), &'static str> {
    let (path, index) = reference_parts(reference, strings.len())?;
    let mut root = Value::Object(std::mem::take(transcript));
    restore_path(&mut root, &path, strings[index])?;
    let Value::Object(restored) = root else {
        return Err("invalid_string_reference");
    };
    *transcript = restored;
    Ok(())
}

/// Walk an existing typed path and restore the final empty slot.
fn restore_path(target: &mut Value, path: &[Value], value: &str) -> Result<(), &'static str> {
    let (head, rest) = path.split_first().ok_or("invalid_string_reference")?;
    let slot = child_slot(target, head)?;
    if rest.is_empty() {
        if !slot.is_null() {
            return Err("occupied_string_reference");
        }
        *slot = Value::String(value.to_string());
        return Ok(());
    }
    restore_path(slot, rest, value)
}

/// Resolve one existing object key or list index.
fn child_slot<'a>(target: &'a mut Value, key: &Value) -> Result<&'a mut Value, &'static str> {
    match (target, key) {
        (Value::Object(map), Value::String(name)) => {
            map.get_mut(name).ok_or("invalid_string_reference")
        }
        (Value::Array(items), Value::Number(number)) => number
            .as_u64()
            .and_then(|index| usize::try_from(index).ok())
            .filter(|index| *index < items.len())
            .and_then(move |index| items.get_mut(index))
            .ok_or("invalid_string_reference"),
        _ => Err("invalid_string_reference"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use serde_json::json;

    fn snapshot(transcript: Value, strings: Vec<&str>, references: Value) -> (Vec<u8>, String) {
        let packed = json!({
            "transcript": transcript,
            "strings": strings,
            "references": references,
        });
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        std::io::Write::write_all(
            &mut encoder,
            serde_json::to_string(&packed).unwrap().as_bytes(),
        )
        .unwrap();
        let data = encoder.finish().unwrap();
        let digest: String = Sha256::digest(&data)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        (data, digest)
    }

    #[test]
    fn chunk_response_requires_the_transfer_contract() {
        let valid = json!({
            "success": true,
            "transcriptProtocolVersion": 2,
            "transfer": {
                "snapshotId": "a".repeat(64),
                "encoding": "gzip+base64+json",
                "offset": 0,
                "nextOffset": 368640,
                "totalBytes": 555367,
                "payload": "H4sIAAAAAAAE/",
            },
        });
        assert!(RuntimeTranscriptChunkResponse::from_value(&valid).is_ok());
        let mut invalid = valid.clone();
        invalid["transfer"]["offset"] = json!(1);
        assert!(RuntimeTranscriptChunkResponse::from_value(&invalid).is_err());
        let mut invalid = valid.clone();
        invalid["success"] = json!(false);
        assert!(RuntimeTranscriptChunkResponse::from_value(&invalid).is_err());
        let mut invalid = valid;
        invalid["transfer"]["nextOffset"] = json!(555367);
        assert!(RuntimeTranscriptChunkResponse::from_value(&invalid).is_err());
    }

    #[test]
    fn chunk_response_serializes_compact_with_aliases_and_null_offset() {
        let value = json!({
            "success": true,
            "transcriptProtocolVersion": 2,
            "transfer": {
                "snapshotId": "b".repeat(64),
                "encoding": "gzip+base64+json",
                "offset": 0,
                "nextOffset": null,
                "totalBytes": 186019,
                "payload": "H4sIAAAAAAAE/",
            },
        });
        let response = RuntimeTranscriptChunkResponse::from_value(&value).unwrap();
        let rendered = serde_json::to_string(&TranscriptPacket::Chunk(response)).unwrap();
        assert!(rendered.starts_with(
            r#"{"success":true,"transcriptProtocolVersion":2,"transfer":{"snapshotId":"bbb"#
        ));
        assert!(rendered.contains(r#""nextOffset":null,"totalBytes":186019,"payload":"#));
    }

    #[test]
    fn unpack_restores_the_shared_string_pool() {
        let transcript = json!({
            "taskId": "runtime-1",
            "workspacePath": null,
            "runtime": "codex",
            "turns": [],
            "title": null,
        });
        let (data, digest) = snapshot(
            transcript,
            vec!["/work/project"],
            json!([{"path": ["workspacePath"], "index": 0}]),
        );
        let response = unpack_transcript(&data, &digest).expect("unpacks");
        let rendered = serde_json::to_value(response).unwrap();
        assert_eq!(rendered["workspacePath"], "/work/project");
    }

    #[test]
    fn unpack_rejects_a_snapshot_digest_mismatch() {
        let (data, _) = snapshot(
            json!({"taskId": "t", "workspacePath": "/w", "runtime": "codex", "turns": []}),
            Vec::new(),
            json!([]),
        );
        assert_eq!(
            unpack_transcript(&data, &"0".repeat(64)).unwrap_err(),
            "snapshot_digest_mismatch"
        );
    }

    #[test]
    fn decode_chunk_enforces_the_byte_bound() {
        let encoded = base64::engine::general_purpose::STANDARD.encode(vec![0u8; 4]);
        assert_eq!(decode_chunk(&encoded).unwrap().len(), 4);
        assert_eq!(decode_chunk("!!!").unwrap_err(), "invalid_base64");
    }
}
