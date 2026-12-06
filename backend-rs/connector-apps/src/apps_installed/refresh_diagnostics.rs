// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Instant;

use brz_http::reqwest::Response;
use serde_json::Value;
use url::Url;
use wegent_identity::flexible_auth::hex_sha256;

pub(super) struct TokenResponseMetadata {
    status: u16,
    request_id: Option<String>,
    content_length: Option<u64>,
    retry_after_seconds: Option<u64>,
}

impl TokenResponseMetadata {
    pub(super) fn from_response(response: &Response) -> Self {
        let header = |name| response.headers().get(name)?.to_str().ok();
        Self {
            status: response.status().as_u16(),
            request_id: ["x-acs-request-id", "x-request-id"]
                .into_iter()
                .find_map(|name| crate::log_safe_request_id(header(name)?))
                .map(str::to_owned),
            content_length: header("content-length").and_then(|value| value.parse().ok()),
            retry_after_seconds: header("retry-after").and_then(|value| value.parse().ok()),
        }
    }
}

pub(super) struct TokenExchangeLog<'a> {
    connector: &'a str,
    endpoint: &'a str,
    form: &'a [(&'a str, &'a str)],
    started: Instant,
}

impl<'a> TokenExchangeLog<'a> {
    pub(super) fn new(
        connector: &'a str,
        endpoint: &'a str,
        form: &'a [(&'a str, &'a str)],
    ) -> Self {
        Self {
            connector,
            endpoint,
            form,
            started: Instant::now(),
        }
    }

    pub(super) fn failure(
        &self,
        response: Option<&TokenResponseMetadata>,
        body: Option<&Value>,
        stage: &str,
        rejection: Option<&str>,
    ) {
        let form_value = |key| {
            self.form
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| *value)
        };
        let field_present = |key| {
            body.and_then(|body| body.get(key))
                .is_some_and(|value| !value.is_null())
        };
        let message = if rejection.is_some() {
            "connector token endpoint rejected the refresh token"
        } else {
            "connector token endpoint did not return a usable grant"
        };
        let endpoint = log_url(self.endpoint);
        let resource = form_value("resource").and_then(log_url);
        tracing::warn!(
            connector = self.connector,
            request_id = crate::request_id().as_deref(),
            failure_stage = stage,
            method = "POST",
            token_endpoint_origin = endpoint
                .as_ref()
                .map(|url| url.origin().ascii_serialization())
                .as_deref(),
            token_endpoint_path_fingerprint = endpoint
                .as_ref()
                .map(|url| hex_sha256(url.path().as_bytes()))
                .as_deref(),
            resource_origin = resource
                .as_ref()
                .map(|url| url.origin().ascii_serialization())
                .as_deref(),
            grant_type = "refresh_token",
            client_id_fingerprint = form_value("client_id")
                .map(|value| hex_sha256(value.as_bytes()))
                .as_deref(),
            request_refresh_token_present = form_value("refresh_token").is_some(),
            client_secret_present = form_value("client_secret").is_some(),
            upstream_http_status = response.map(|metadata| metadata.status),
            upstream_request_id = response.and_then(|metadata| metadata.request_id.as_deref()),
            response_content_length = response.and_then(|metadata| metadata.content_length),
            retry_after_seconds = response.and_then(|metadata| metadata.retry_after_seconds),
            oauth_error_code = rejection.or_else(|| diagnostic_oauth_code(body)),
            json_body_parsed = body.is_some(),
            error_description_present = field_present("error_description"),
            response_access_token_present = field_present("access_token"),
            response_refresh_token_present = field_present("refresh_token"),
            elapsed_ms = self.started.elapsed().as_millis() as u64,
            "{message}"
        );
    }
}

fn log_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    Some(url)
}

fn diagnostic_oauth_code(body: Option<&Value>) -> Option<&'static str> {
    match body?.get("error")?.as_str()? {
        "invalid_client" => Some("invalid_client"),
        "invalid_request" => Some("invalid_request"),
        "unauthorized_client" => Some("unauthorized_client"),
        "unsupported_grant_type" => Some("unsupported_grant_type"),
        "invalid_scope" => Some("invalid_scope"),
        "temporarily_unavailable" => Some("temporarily_unavailable"),
        "server_error" => Some("server_error"),
        _ => Some("unrecognized"),
    }
}
