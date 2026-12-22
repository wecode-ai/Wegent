// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/v4/ci/lint` — a GitLab CI-lint SSRF scanner probe path.
//!
//! The recorded request body is the scanner's `include: remote:
//! http://127.0.0.1:9100/test.yml` payload, and no router in the Python
//! source registers a `/v4` prefix: `app/api/api.py` mounts feature routers
//! under their own prefixes (`/v1`, `/tasks`, `/users`, ...) and no module
//! registers `/api/v4`, so FastAPI answers the probe with its default
//! `404 {"detail":"Not Found"}`.
//!
//! The faithful cutover registers `POST /api/v4/ci/lint` so the request is
//! routed to the Rust listener instead of proxying to the Python fallback
//! (which answers `502 "fallback upstream unavailable"` whenever the Python
//! upstream is not live, as during replay). The handler returns exactly the
//! source's framework 404 body with an `application/json` content type, and
//! the request-ID filter stamps the response like every other Rust API.

use brz_http_server::StatusCode;

use crate::http_compat::FastApiError;

/// `POST /api/v4/ci/lint`: return FastAPI's default not-found body for the
/// scanner probe path the source does not register.
#[brz_http_server::post("/api/v4/ci/lint", access = public)]
async fn ci_lint_probe() -> Result<(), FastApiError> {
    // FastAPI's default HTTPException(404) renders `{"detail":"Not Found"}`
    // as `application/json`; reproduce it exactly.
    Err(FastApiError::detail(StatusCode::NOT_FOUND, "Not Found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn returns_the_fastapi_default_not_found_response() {
        let error = ci_lint_probe().await.unwrap_err();
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        // FastAPI's default 404 body rendered by the shared error mapper.
        assert_eq!(error.validation_detail(), r#""Not Found""#);
    }

    #[test]
    fn route_is_registered() {
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const POST: u16 = 1 << 5;
        let registered = brz_http_server::__private::inventory::iter::<
            crate::__http_registry_http_apis::Entry,
        >()
        .flat_map(|entry| (entry.0.routes)())
        .any(|route| route.path == "/api/v4/ci/lint" && route.methods & POST != 0);
        assert!(
            registered,
            "POST /api/v4/ci/lint must be registered by the router"
        );
    }
}
