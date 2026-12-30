// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Numeric request fields accepted by the project write schemas.

use crate::http_compat::FastApiError;
use serde_json::{Value, json};

pub(super) fn integer(input: &Value) -> Option<i64> {
    match input {
        Value::Bool(v) => Some(i64::from(*v)),
        Value::Number(n) if n.is_f64() => n
            .as_f64()
            .filter(|v| v.fract() == 0.0 && *v >= i64::MIN as f64 && *v < i64::MAX as f64)
            .map(|v| v as i64),
        Value::String(s) => {
            let s = s.trim();
            let whole = match s.split_once('.') {
                Some((whole, tail)) if !tail.is_empty() && tail.bytes().all(|b| b == b'0') => whole,
                _ => s,
            };
            whole.parse().ok()
        }
        _ => input.as_i64(),
    }
}

pub(super) fn positive_id(body: &Value, key: &str) -> Result<i64, FastApiError> {
    let Some(input) = body.get(key) else {
        return Err(FastApiError::request_validation(json!([{
            "type": "missing", "loc": ["body", key], "msg": "Field required", "input": body,
        }])));
    };
    let id = integer(input);
    match id {
        Some(id) if id > 0 => Ok(id),
        Some(_) => Err(FastApiError::request_validation(json!([{
            "type": "greater_than_equal", "loc": ["body", key],
            "msg": "Input should be greater than or equal to 1", "input": input, "ctx": {"ge": 1},
        }]))),
        None => {
            let (kind, message) = if input.is_string() {
                (
                    "int_parsing",
                    "Input should be a valid integer, unable to parse string as an integer",
                )
            } else if input.is_number() {
                (
                    "int_from_float",
                    "Input should be a valid integer, got a number with a fractional part",
                )
            } else {
                ("int_type", "Input should be a valid integer")
            };
            Err(FastApiError::request_validation(json!([{
                "type": kind, "loc": ["body", key], "msg": message, "input": input,
            }])))
        }
    }
}
