// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! FastAPI pagination query parsing for administrator lists.
use serde_json::json;
use wegent_http_compat::FastApiError;

/// Parse an optional integer query parameter with FastAPI/pydantic
/// `int_parsing` and range (`greater_than_equal`/`less_than_equal`) errors.
pub(super) fn parse_query_int(
    raw: Option<&str>,
    field: &str,
    default: i64,
    min: Option<i64>,
    max: Option<i64>,
) -> Result<i64, FastApiError> {
    let Some(value) = raw else {
        return Ok(default);
    };
    let parsed = wegent_http_compat::validation::lax_i64(value).map_err(|_| {
        validation_error(
            field,
            "int_parsing",
            "Input should be a valid integer, unable to parse string as an integer",
            value,
            None,
        )
    })?;
    if let Some(min) = min
        && parsed < min
    {
        return Err(validation_error(
            field,
            "greater_than_equal",
            &format!("Input should be greater than or equal to {min}"),
            value,
            Some(json!({"ge": min})),
        ));
    }
    if let Some(max) = max
        && parsed > max
    {
        return Err(validation_error(
            field,
            "less_than_equal",
            &format!("Input should be less than or equal to {max}"),
            value,
            Some(json!({"le": max})),
        ));
    }
    Ok(parsed)
}

/// The application's `validation_exception_handler` 422 body for one invalid
/// query parameter: `{error_code, detail, errors}`. Pydantic reports the raw
/// query value as `input` and the constraint as `ctx`.
fn validation_error(
    field: &str,
    kind: &str,
    message: &str,
    input: &str,
    ctx: Option<serde_json::Value>,
) -> FastApiError {
    let mut entry = json!({
        "type": kind,
        "loc": ["query", field],
        "msg": message,
        "input": input,
    });
    if let Some(ctx) = ctx {
        entry["ctx"] = ctx;
    }
    FastApiError::request_validation(json!([entry]))
}
