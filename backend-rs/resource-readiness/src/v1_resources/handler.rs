// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/resources` — the user's owned agents and execution environments
//! (`app.api.endpoints.workspaces.list_personal_resources`).
use crate::ResourceReadinessState;
use crate::http_compat::FastApiError;
use wegent_identity::flexible_auth::{ExecutionScope, ScopedUser};

use super::service;
use serde_json::Value;

/// Query parameters for `GET /api/v1/resources`. `include_readiness` is parsed
/// from its raw string so a FastAPI-invalid literal renders the pydantic 422
/// body instead of a framework deserialization error.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
pub struct ResourcesQuery {
    pub catalog: Option<String>,
    pub project_id: Option<String>,
    pub group_id: Option<String>,
    pub include_activity: Option<String>,
    pub include_readiness: Option<String>,
}

/// `Query(True)` boolean parsing (pydantic v2 accepted literals), returning
/// the application's 422 body for any other value.
pub fn parse_include_readiness(raw: Option<&str>) -> Result<bool, FastApiError> {
    parse_flag(raw, "include_readiness", true)
}

fn parse_flag(raw: Option<&str>, name: &str, default: bool) -> Result<bool, FastApiError> {
    let Some(value) = raw else {
        return Ok(default);
    };
    match value.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" | "y" | "t" => Ok(true),
        "false" | "0" | "no" | "off" | "n" | "f" => Ok(false),
        _ => Err(FastApiError::request_validation([serde_json::json!({
            "type": "bool_parsing",
            "loc": ["query", name],
            "msg": "Input should be a valid boolean, unable to interpret input",
            "input": value,
        })])),
    }
}

/// `group_id: int | None = Query(None, gt=0, le=2**63 - 1)`.
fn parse_group_id(raw: Option<&str>) -> Result<Option<i64>, FastApiError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let Some(parsed) = parse_pydantic_int(value) else {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type": "int_parsing",
            "loc": ["query", "group_id"],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": value,
        })]));
    };
    if parsed <= 0 {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type":"greater_than","loc":["query","group_id"],"input":value,
            "msg":"Input should be greater than 0","ctx":{"gt":0}
        })]));
    }
    if parsed > i128::from(i64::MAX) {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type":"less_than_equal","loc":["query","group_id"],"input":value,
            "msg":"Input should be less than or equal to 9223372036854775807",
            "ctx":{"le": i64::MAX}
        })]));
    }
    Ok(i64::try_from(parsed).ok())
}

/// Pydantic's lax `int` parsing of a query string.
fn parse_pydantic_int(raw: &str) -> Option<i128> {
    let normalized = strip_digit_underscores(raw.trim())?;
    let (negative, unsigned) = match normalized.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (
            false,
            normalized.strip_prefix('+').unwrap_or(normalized.as_str()),
        ),
    };
    let whole = match unsigned.split_once('.') {
        Some((whole, fraction)) if !fraction.is_empty() && fraction.bytes().all(|b| b == b'0') => {
            whole
        }
        Some(_) => return None,
        None => unsigned,
    };
    if whole.is_empty() || !whole.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    match whole.parse::<i128>() {
        Ok(value) if negative => Some(-value),
        Ok(value) => Some(value),
        Err(_) if negative => Some(i128::MIN),
        Err(_) => Some(i128::MAX),
    }
}

/// Python's single underscores between digits.
fn strip_digit_underscores(text: &str) -> Option<String> {
    if !text.contains('_') {
        return Some(text.to_owned());
    }
    let bytes = text.as_bytes();
    let mut normalized = String::with_capacity(text.len());
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'_' {
            let previous_is_digit = index > 0 && bytes[index - 1].is_ascii_digit();
            let next_is_digit = index + 1 < bytes.len() && bytes[index + 1].is_ascii_digit();
            if !previous_is_digit || !next_is_digit {
                return None;
            }
        } else {
            normalized.push(*byte as char);
        }
    }
    Some(normalized)
}

/// GET /api/v1/resources: list the current user's owned agents and execution
/// environments.
#[brz_http_server::get("/api/v1/resources")]
async fn list_personal_resources(
    #[inject(state)] state: &ResourceReadinessState,
    #[auth] current_user: ScopedUser,
    query: brz_http_server::Query<ResourcesQuery>,
) -> Result<Value, FastApiError> {
    let group = match current_user.1 {
        ExecutionScope::Personal => false,
        ExecutionScope::ProjectGroup => true,
        ExecutionScope::LegacyTask(task) => state
            .runtime_task_scope
            .is_project_group(task, i64::from(current_user.0.id))
            .await
            .map_err(|_| FastApiError::unhandled())?,
    };
    if group {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::FORBIDDEN,
            "Personal resource access is unavailable",
        ));
    }
    let activity = parse_flag(query.include_activity.as_deref(), "include_activity", false)?;
    let include_readiness = parse_include_readiness(query.include_readiness.as_deref())?;
    let group_id = parse_group_id(query.group_id.as_deref())?;
    let user = i64::from(current_user.0.id);
    match query.catalog.as_deref() {
        Some("agents") => match query.project_id.as_deref() {
            Some(project) => super::project_market::list(state, user, project).await,
            None => super::market::list(state, user, activity).await,
        },
        Some("groups") => {
            super::groups::list(state, user, query.project_id.as_deref(), group_id).await
        }
        None => serde_json::to_value(
            service::list_personal_resources(state, &current_user.0, include_readiness).await?,
        )
        .map_err(|_| FastApiError::unhandled()),
        Some(other) => Err(FastApiError::request_validation([serde_json::json!({
            "type":"literal_error","loc":["query","catalog"],"input":other,
            "msg":"Input should be 'agents' or 'groups'","ctx":{"expected":"'agents' or 'groups'"}
        })])),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The defaulted flag keeps the full readiness projection.
    #[test]
    fn include_readiness_defaults_to_true() {
        assert!(parse_include_readiness(None).unwrap());
        assert!(!parse_include_readiness(Some("false")).unwrap());
        assert!(parse_include_readiness(Some("1")).unwrap());
    }

    /// An unparsable literal renders the pydantic 422 body.
    #[test]
    fn include_readiness_rejects_unknown_literals() {
        let error = parse_include_readiness(Some("maybe")).unwrap_err();
        assert_eq!(
            error.status(),
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(error.body_json()["errors"][0]["type"], "bool_parsing");
    }

    #[test]
    fn group_id_uses_the_pydantic_query_contract() {
        assert_eq!(parse_group_id(Some(" 7 ")).unwrap(), Some(7));
        assert_eq!(parse_group_id(Some("7.0")).unwrap(), Some(7));
        for (raw, kind) in [
            ("0", "greater_than"),
            ("abc", "int_parsing"),
            ("9223372036854775808", "less_than_equal"),
        ] {
            let error = parse_group_id(Some(raw)).unwrap_err();
            assert_eq!(
                error.status(),
                brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
            );
            assert_eq!(error.body_json()["errors"][0]["type"], kind, "{raw}");
        }
    }
}
