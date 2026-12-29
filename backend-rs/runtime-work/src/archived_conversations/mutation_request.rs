// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::{
    NormalizedAddress,
    http_compat::FastApiError,
    runtime_work_transcript_request::{bool_field, decode_task_address, pydantic_error},
};
use serde_json::{Value, json};

fn model_error(body: &Value) -> Value {
    pydantic_error(
        "model_attributes_type",
        &["body"],
        "Input should be a valid dictionary or object to extract fields from",
        body,
        None,
    )
}

pub(super) fn address(
    body: &Value,
    archive: bool,
) -> Result<(NormalizedAddress, bool), Vec<Value>> {
    let object = body.as_object().ok_or_else(|| vec![model_error(body)])?;
    let mut errors = Vec::new();
    let address = decode_task_address(object, &mut errors);
    let cleanup = archive
        && bool_field(
            object,
            "cleanupWorktree",
            &["cleanupWorktree", "cleanup_worktree"],
            &mut errors,
        )
        .unwrap_or(false);
    let Some(address) = address.filter(|_| errors.is_empty()) else {
        return Err(errors);
    };
    if address.task_id.trim().is_empty() {
        return Err(vec![pydantic_error(
            "string_too_short",
            &["body", "taskId"],
            "String should have at least 1 character",
            &json!(address.task_id),
            Some(json!({"min_length":1})),
        )]);
    }
    Ok((
        NormalizedAddress::new(
            address.device_id,
            address.workspace_path.as_deref(),
            &address.task_id,
            address.runtime_handle.as_ref(),
        ),
        cleanup,
    ))
}

pub(super) fn items(body: &Value) -> Result<Vec<NormalizedAddress>, FastApiError> {
    if !body.is_object() {
        return Err(FastApiError::request_validation([model_error(body)]));
    }
    let Some(input) = body.get("items") else {
        return Ok(Vec::new());
    };
    let items = input.as_array().ok_or_else(|| {
        FastApiError::request_validation([pydantic_error(
            "list_type",
            &["body", "items"],
            "Input should be a valid list",
            input,
            None,
        )])
    })?;
    let mut errors = Vec::new();
    let mut addresses = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        match address(item, false) {
            Ok((address, _)) => addresses.push(address),
            Err(entries) => {
                for mut error in entries {
                    if let Some(loc) = error["loc"].as_array_mut() {
                        loc.splice(1..1, [json!("items"), json!(index)]);
                    }
                    errors.push(error);
                }
            }
        }
    }
    if errors.is_empty() {
        Ok(addresses)
    } else {
        Err(FastApiError::request_validation(errors))
    }
}
