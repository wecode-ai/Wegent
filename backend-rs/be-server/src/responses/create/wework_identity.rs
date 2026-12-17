// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Native Wework resource IDs and diagnostics for rejected continuations.
use base64::Engine as _;
use brz_http_server::StatusCode;
use wegent_identity::flexible_auth::hex_sha256;

use super::WeworkResponseCreate;
use crate::http_compat::{FastApiError, log_safe_request_id};

const MAX_ID_BYTES: usize = 8192;

/// `_encode`: `<prefix>` + base64url(JSON array) without padding.
pub(super) fn encode_identity(prefix: &str, parts: &[&str]) -> String {
    let payload = serde_json::to_vec(parts).expect("JSON arrays of strings serialize");
    format!(
        "{prefix}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload)
    )
}

/// `conversation_id`.
pub(super) fn conversation_id(device_id: &str, task_id: &str) -> String {
    encode_identity("conv_", &[device_id, task_id])
}

pub(super) fn continuation_address(
    body: &WeworkResponseCreate,
    request_id: Option<&str>,
    user_name: &str,
) -> Result<(String, String), FastApiError> {
    let (field, id, address) = match (&body.conversation, &body.previous_response_id) {
        (Some(id), _) => ("conversation", id, conversation_address(id)),
        (None, Some(id)) => (
            "previous_response_id",
            id,
            response_identity(id).map(|(device, task, _)| (device, task)),
        ),
        (None, None) => {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "conversation or previous_response_id is required",
            ));
        }
    };
    address.map_err(|reason| {
        wegent_execution_completion::chat_metrics::record_invalid_wework_id(field, reason);
        // Handles contain device, task and message IDs. Never log the handle or parser input.
        tracing::warn!(
            request_id = request_id.and_then(log_safe_request_id),
            user_name = ?user_name,
            field,
            id_bytes = id.len(),
            id_sha256 = (id.len() <= MAX_ID_BYTES).then(|| hex_sha256(id.as_bytes())).as_deref(),
            reason,
            "Invalid Wework resource ID"
        );
        FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid Wework resource ID")
    })
}

pub(super) fn conversation_address(identifier: &str) -> Result<(String, String), &'static str> {
    let [device, task] = decode_identity(identifier, "conv_")?;
    Ok((device, task))
}

pub(super) fn response_identity(
    identifier: &str,
) -> Result<(String, String, String), &'static str> {
    let [device, task, message] = decode_identity(identifier, "resp_")?;
    Ok((device, task, message))
}

fn decode_identity<const N: usize>(
    identifier: &str,
    prefix: &str,
) -> Result<[String; N], &'static str> {
    if identifier.len() > MAX_ID_BYTES {
        return Err("too_long");
    }
    let value = identifier.strip_prefix(prefix).ok_or("invalid_prefix")?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| "invalid_base64url")?;
    let parts: Vec<String> = serde_json::from_slice(&bytes).map_err(|error| {
        if error.is_eof() {
            "incomplete_json"
        } else if error.is_data() {
            "invalid_string_array"
        } else {
            "invalid_json"
        }
    })?;
    let parts: [String; N] = parts.try_into().map_err(|_| "wrong_part_count")?;
    if parts.iter().any(String::is_empty) {
        return Err("empty_part");
    }
    Ok(parts)
}
