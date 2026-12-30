// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Request ID compatibility for APIs selected by the Rust gateway route table.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::net::SocketAddr;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU32, Ordering};

use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, Request};
use hyper::body::Incoming;

use crate::{GatewayResponse, RustApi};

const X_REQUEST_ID: HeaderName = HeaderName::from_static("x-request-id");
const HEX: &[u8; 16] = b"0123456789abcdef";
static NEXT_REQUEST_ID: OnceLock<AtomicU32> = OnceLock::new();

/// Reuses the incoming request ID or generates one for every non-root Rust API.
#[derive(Clone)]
pub struct RequestIdFilter<S> {
    inner: S,
}

impl<S> RequestIdFilter<S> {
    pub(crate) const fn new(inner: S) -> Self {
        Self { inner }
    }
}

impl<S> RustApi for RequestIdFilter<S>
where
    S: RustApi,
{
    async fn call(&self, mut request: Request<Incoming>, peer_addr: SocketAddr) -> GatewayResponse {
        if let Some(response) = super::reject_invalid_request_target(request.uri()) {
            return response;
        }
        // The source's request-id middleware publishes the id to the handler
        // (`request.state.request_id` / `get_request_id()`) before the route
        // runs (`app/main.py:718-724`), so the handler sees the same value the
        // response echoes. Expose it on the forwarded request as well.
        let request_id = if exposes_request_id(request.uri().path()) {
            Some(apply_request_id(request.headers_mut()))
        } else {
            None
        };
        let mut response = self.inner.call(request, peer_addr).await;
        // The source's request-id middleware belongs to the FastAPI app; a
        // Socket.IO WebSocket upgrade is accepted by `socketio.ASGIApp` outside
        // it, so a protocol switch carries no request-id response header.
        if let Some(request_id) = request_id {
            expose_response_request_id(&mut response, request_id);
        }
        response
    }
}

/// Echo the request id on every response except a protocol switch.
fn expose_response_request_id<B>(response: &mut http::Response<B>, request_id: HeaderValue) {
    if response.status() != http::StatusCode::SWITCHING_PROTOCOLS {
        response.headers_mut().insert(X_REQUEST_ID, request_id);
    }
}

/// The recorded root response carries no request-id header, so the root path
/// keeps the source's bare response.
fn exposes_request_id(path: &str) -> bool {
    path != "/"
}

/// Reuse the incoming request ID or generate one, and expose it on the request
/// headers so handlers read the value the response will echo.
fn apply_request_id(headers: &mut HeaderMap) -> HeaderValue {
    let request_id = headers
        .get(X_REQUEST_ID)
        .filter(|value| !value.as_bytes().is_empty())
        // HeaderValue clones share their backing bytes, so forwarding an
        // existing request ID does not copy the header contents.
        .cloned()
        .unwrap_or_else(generated_request_id);
    headers.insert(X_REQUEST_ID, request_id.clone());
    request_id
}

fn generated_request_id() -> HeaderValue {
    // Randomize the process-local sequence once, then keep the hot path to a
    // relaxed atomic increment and stack-only encoding. The response must own
    // its header bytes, so HeaderValue performs the only required copy here.
    let value = NEXT_REQUEST_ID
        .get_or_init(|| {
            let mut hasher = RandomState::new().build_hasher();
            hasher.write_u32(std::process::id());
            AtomicU32::new(hasher.finish() as u32)
        })
        .fetch_add(1, Ordering::Relaxed);
    let mut encoded = [0_u8; 8];
    for (byte, pair) in value.to_be_bytes().into_iter().zip(encoded.chunks_mut(2)) {
        pair[0] = HEX[(byte >> 4) as usize];
        pair[1] = HEX[(byte & 0x0f) as usize];
    }
    HeaderValue::from_bytes(&encoded).expect("hex request ID is a valid header value")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reuses_the_incoming_request_id() {
        let mut headers = HeaderMap::from_iter([(
            X_REQUEST_ID,
            HeaderValue::from_static("wework-http-d2ca12c2-a9f8-4241-b93b-56fff44367e6"),
        )]);

        let request_id = apply_request_id(&mut headers);

        assert_eq!(
            request_id,
            "wework-http-d2ca12c2-a9f8-4241-b93b-56fff44367e6"
        );
        assert_eq!(headers[X_REQUEST_ID], request_id);
    }

    #[test]
    fn generates_an_eight_character_hex_id_when_absent_or_empty() {
        for mut headers in [
            HeaderMap::new(),
            HeaderMap::from_iter([(X_REQUEST_ID, HeaderValue::from_static(""))]),
        ] {
            let request_id = apply_request_id(&mut headers);
            let text = request_id.to_str().unwrap();
            assert_eq!(text.len(), 8);
            assert!(text.bytes().all(|byte| byte.is_ascii_hexdigit()));
            // The handler-visible request header carries the same id.
            assert_eq!(headers[X_REQUEST_ID], request_id);
        }
    }

    #[test]
    fn generated_ids_are_distinct() {
        assert_ne!(generated_request_id(), generated_request_id());
    }

    #[test]
    fn skips_the_root_path_even_when_the_request_has_an_id() {
        assert!(!exposes_request_id("/"));
        assert!(exposes_request_id("/api/devices"));
    }

    #[test]
    fn protocol_switches_do_not_echo_the_request_id() {
        let mut upgrade = http::Response::new(());
        *upgrade.status_mut() = http::StatusCode::SWITCHING_PROTOCOLS;
        expose_response_request_id(&mut upgrade, HeaderValue::from_static("abcd1234"));
        assert!(upgrade.headers().get(X_REQUEST_ID).is_none());

        let mut ok = http::Response::new(());
        expose_response_request_id(&mut ok, HeaderValue::from_static("abcd1234"));
        assert_eq!(ok.headers()[X_REQUEST_ID], "abcd1234");
    }
}
