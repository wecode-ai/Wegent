// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! HTTP compatibility filters for the hybrid server and migrated Rust APIs.

mod cors;
mod request_id;
mod response_cors;

pub(crate) use cors::{FastApiCorsFilter, gateway_cors, server_config};
pub use request_id::RequestIdFilter;
pub use response_cors::SourceCorsFilter;
pub(crate) use wegent_http_compat::source_cors;

/// Uvicorn rejects unescaped non-ASCII request targets at the protocol
/// layer, before the app assigns a request ID, applies CORS or authenticates.
/// Hyper accepts valid UTF-8 here. Inspect the raw path and query so valid
/// percent-encoded input still reaches the handler unchanged.
fn reject_invalid_request_target(uri: &http::Uri) -> Option<crate::GatewayResponse> {
    use http_body_util::{BodyExt, Full};

    if uri.path_and_query()?.as_str().is_ascii() {
        return None;
    }
    let body = Full::new(bytes::Bytes::from_static(b"Invalid HTTP request received."))
        .map_err(|never| match never {})
        .boxed();
    Some(
        http::Response::builder()
            .status(http::StatusCode::BAD_REQUEST)
            .header(http::header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(http::header::CONNECTION, "close")
            .extension(brz_http_gateway::ResponseCors::Skip)
            .body(body)
            .expect("static HTTP error headers"),
    )
}
