// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Metadata edits for an existing Sites project.

use super::application_types::parse_site;
use super::environment::quote;
use super::response::SiteResponse;
use super::upstream::{SitesClient, SitesError, WriteHeaders};
use crate::{auth::SessionUser, http_compat::FastApiError};
use brz_http_server::StatusCode;
use serde_json::{Value, json};

const PROJECT: &str = "http://sites/api/v1/projects/metadata";

#[brz_http_server::put("/api/sites/:siteid/network")]
async fn update_site_network(
    #[inject(sites)] client: &SitesClient,
    #[auth] user: SessionUser,
    siteid: &str,
    body: Value,
) -> Result<SiteResponse, FastApiError> {
    let network = network_scope(&body)?;
    let document = client
        .set_network(siteid, &user.user_name, network)
        .await
        .map_err(SitesError::into_fastapi_error)?;
    document
        .as_ref()
        .and_then(|value| parse_site(value).ok())
        .ok_or_else(|| SitesError::UpstreamUnavailable.into_fastapi_error())
}

fn network_scope(body: &Value) -> Result<&str, FastApiError> {
    let fields = body.as_object().ok_or_else(|| invalid_body(body))?;
    match fields.get("network") {
        Some(Value::String(value)) if matches!(value.as_str(), "inner" | "outer") => Ok(value),
        Some(value) => Err(FastApiError::request_validation([json!({
            "type":"literal_error","loc":["body","network"],
            "msg":"Input should be 'inner' or 'outer'","input":value,
            "ctx":{"expected":"'inner' or 'outer'"}
        })])),
        None => Err(FastApiError::request_validation([json!({
            "type":"missing","loc":["body","network"],"msg":"Field required","input":body
        })])),
    }
}

#[brz_http_server::patch("/api/sites/:siteid")]
async fn update_site_metadata(
    #[inject(sites)] client: &SitesClient,
    #[auth] user: SessionUser,
    siteid: &str,
    body: Value,
) -> Result<SiteResponse, FastApiError> {
    let changes = metadata_changes(&body)?;
    let candidate = wegent_identity::wework_auth_tokens::uuid4_hex()?;
    let suffix = candidate.replace('-', "");
    let key = format!("project-update-{suffix}");
    let path = format!("/api/v1/projects/{}", quote(siteid));
    let document = client
        .write_json(
            brz_http::Method::PATCH,
            PROJECT,
            &path,
            WriteHeaders {
                username: &user.user_name,
                key: &key,
                request_id: None,
            },
            &changes,
        )
        .await
        .map_err(SitesError::into_fastapi_error)?;
    document
        .as_ref()
        .and_then(|value| parse_site(value).ok())
        .ok_or_else(|| SitesError::UpstreamUnavailable.into_fastapi_error())
}

pub(super) fn invalid_body(body: &Value) -> FastApiError {
    FastApiError::request_validation([json!({
        "type":"model_attributes_type","loc":["body"],
        "msg":"Input should be a valid dictionary or object to extract fields from",
        "input":body
    })])
}

pub(super) fn validate_length(
    value: &str,
    loc: [&str; 2],
    min: usize,
    max: usize,
    errors: &mut Vec<Value>,
) {
    let n = value.chars().count();
    if n < min {
        let unit = if min == 1 { "character" } else { "characters" };
        errors.push(json!({"type":"string_too_short","loc":loc,
            "msg":format!("String should have at least {min} {unit}"),
            "input":value,"ctx":{"min_length":min}}));
    } else if n > max {
        errors.push(json!({"type":"string_too_long","loc":loc,
            "msg":format!("String should have at most {max} characters"),
            "input":value,"ctx":{"max_length":max}}));
    }
}

fn metadata_changes(body: &Value) -> Result<Value, FastApiError> {
    let fields = body.as_object().ok_or_else(|| invalid_body(body))?;
    let mut errors = Vec::new();
    for (field, min, max) in [
        ("title", 1, 255),
        ("name", 1, 255),
        ("custom_domain_prefix", 4, 63),
    ] {
        let loc = ["body", field];
        match fields.get(field) {
            None | Some(Value::Null) => {}
            Some(Value::String(s)) => validate_length(s, loc, min, max, &mut errors),
            Some(value) => errors.push(json!({"type":"string_type","loc":loc,
                "msg":"Input should be a valid string","input":value})),
        }
    }
    if !errors.is_empty() {
        return Err(FastApiError::request_validation(errors));
    }
    let invalid = |msg: &str| {
        FastApiError::json_body(
            StatusCode::BAD_REQUEST,
            json!({"detail":{"code":"validation_error","message":msg}}),
        )
    };
    let mut changes = json!({});
    if let Some(title) = fields.get("title").or_else(|| fields.get("name")) {
        let title = title
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| invalid("Site title is required"))?;
        changes["title"] = json!(title);
    }
    if let Some(prefix) = fields.get("custom_domain_prefix") {
        changes["custom_domain_prefix"] =
            json!(prefix.as_str().map(str::trim).filter(|s| !s.is_empty()));
    } else if changes.get("title").is_none() {
        return Err(invalid("No editable site fields were provided"));
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn network_requires_an_explicit_scope() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(path, _)| *path == "/api/sites/:siteid/network")
        );
        for scope in ["inner", "outer"] {
            assert_eq!(network_scope(&json!({"network":scope})).unwrap(), scope);
        }
        for input in [
            json!({}),
            json!([]),
            json!({"network":null}),
            json!({"network":"outer "}),
        ] {
            assert_eq!(
                network_scope(&input).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
    }

    #[test]
    fn title_overrides_alias_and_domain_null_clears_it() {
        assert_eq!(
            metadata_changes(&json!({"title":" new ","name":"old","custom_domain_prefix":null}))
                .unwrap(),
            json!({"title":"new","custom_domain_prefix":null})
        );
        assert_eq!(
            metadata_changes(&json!({"name":"alias"})).unwrap(),
            json!({"title":"alias"})
        );
        assert_eq!(
            metadata_changes(&json!({"custom_domain_prefix":" team "})).unwrap(),
            json!({"custom_domain_prefix":"team"})
        );
        assert_eq!(
            metadata_changes(&json!({"title":null,"name":"ignored"}))
                .unwrap_err()
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            metadata_changes(&json!({})).unwrap_err().status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            metadata_changes(&json!({"custom_domain_prefix":"x"}))
                .unwrap_err()
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}
