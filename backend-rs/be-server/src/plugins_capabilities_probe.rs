// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/plugins/capabilities` — a retired plugin-marketplace route.
//!
//! The source registered this handler as
//! `installed_plugins.py::get_plugin_marketplace_capabilities` until commit
//! `2a20e7d83` (the enterprise publication workflow) removed it, and no other
//! router registers `/plugins/capabilities`: `app/api/api.py` includes
//! `installed_plugins.router` with `prefix="/plugins"` and
//! `plugin_publications.router` with `prefix="/plugins"`, and neither module
//! defines the path anymore, so FastAPI answers the request with its default
//! `404 {"detail":"Not Found"}`.
//!
//! Routing the path to Rust reproduces that response directly instead of
//! proxying to the Python fallback, which answers `502 "fallback upstream
//! unavailable"` while no Python upstream runs beside the target. The handler
//! is public and ignores the Authorization header, exactly like FastAPI's
//! unmatched-route response: authentication never runs before the 404. The
//! request-ID filter reuses the incoming `x-request-id` (the recorded
//! `wework-mvalrkxf-3c`) like every other Rust API.

use brz_http_server::StatusCode;

use crate::http_compat::FastApiError;

/// `GET /api/plugins/capabilities`: return FastAPI's default not-found body
/// for the retired route the source no longer registers.
#[brz_http_server::get("/api/plugins/capabilities", access = public)]
async fn plugins_capabilities_probe() -> Result<(), FastApiError> {
    // FastAPI's default HTTPException(404) renders `{"detail":"Not Found"}`
    // as `application/json`; reproduce it exactly.
    Err(FastApiError::detail(StatusCode::NOT_FOUND, "Not Found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn returns_the_fastapi_default_not_found_response() {
        let error = plugins_capabilities_probe().await.unwrap_err();
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        // FastAPI's default 404 body rendered by the shared error mapper.
        assert_eq!(error.validation_detail(), r#""Not Found""#);
    }

    #[test]
    fn route_is_registered() {
        const PATH: &str = "/api/plugins/capabilities";

        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;
        let registered = brz_http_server::__private::inventory::iter::<
            crate::__http_registry_http_apis::Entry,
        >()
        .flat_map(|entry| (entry.0.routes)())
        .any(|route| route.path == PATH && route.methods & GET != 0);
        assert!(registered, "GET {PATH} must be registered by the router");
    }
}
