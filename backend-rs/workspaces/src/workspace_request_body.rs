// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Pydantic-compatible request-body primitives shared by the Workspace write
//! endpoints: the outer model error and the lax `int` conversion used by
//! `Field(ge=1)` identifiers.

use serde_json::{Map, Value, json};

use crate::http_compat::FastApiError;

/// The `model_attributes_type` / missing-body error a pydantic model raises
/// when the request body is not a JSON object.
pub(super) fn require_object(body: &Value) -> Result<&Map<String, Value>, FastApiError> {
    let Some(object) = body.as_object() else {
        let error = if body.is_null() {
            json!({"type": "missing", "loc": ["body"], "msg": "Field required", "input": null})
        } else {
            json!({
                "type": "model_attributes_type",
                "loc": ["body"],
                "msg": "Input should be a valid dictionary or object to extract fields from",
                "input": body,
            })
        };
        return Err(FastApiError::request_validation(json!([error])));
    };
    Ok(object)
}

/// Pydantic's lax `int` conversion (`bool`, integral floats, numeric strings).
pub(super) fn integer(input: &Value) -> Option<i64> {
    match input {
        Value::Bool(value) => Some(i64::from(*value)),
        Value::Number(number) if number.is_f64() => number
            .as_f64()
            .filter(|value| {
                value.fract() == 0.0 && *value >= i64::MIN as f64 && *value < i64::MAX as f64
            })
            .map(|value| value as i64),
        Value::String(text) => {
            let text = text.trim();
            let whole = match text.split_once('.') {
                Some((whole, tail)) if !tail.is_empty() && tail.bytes().all(|b| b == b'0') => whole,
                _ => text,
            };
            whole.parse().ok()
        }
        _ => input.as_i64(),
    }
}
