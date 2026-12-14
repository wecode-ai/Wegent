// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/auth/dingtalk/jsapi-sign` — the deployed Source leaves this route
//! unregistered.
//!
//! `backend/dingtalk/__init__.py` includes the `/auth/dingtalk` router (and its
//! `/jsapi-sign` endpoint) only when `settings.AUTH_MODE == "dingtalk"` and the
//! DingTalk configuration validates. The default configuration keeps
//! `AUTH_MODE` empty, so FastAPI never registered the endpoint and answered the
//! default `{"detail":"Not Found"}` 404 (recording `20261126105452`, sequences
//! 96858 and 339979). Mirror that observable behavior with an explicit handler
//! instead of a router-level 404 so the route stays Rust-owned.
use brz_http_server::StatusCode;

use crate::http_compat::FastApiError;

#[brz_http_server::get("/api/auth/dingtalk/jsapi-sign", access = public)]
async fn dingtalk_jsapi_sign() -> Result<(), FastApiError> {
    // The route is unregistered in the Source deployment, so FastAPI's default
    // unmatched-route body is what the recorded exchanges carry.
    Err(FastApiError::detail(StatusCode::NOT_FOUND, "Not Found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    mod probe {
        brz_http_server::registry!(group = dingtalk_jsapi_probe, dependencies());
    }

    #[brz_http_server::get(
        "/api/auth/dingtalk/jsapi-sign",
        group = probe::dingtalk_jsapi_probe,
        access = public
    )]
    async fn probe_handler() -> Result<(), FastApiError> {
        dingtalk_jsapi_sign().await
    }

    #[tokio::test]
    async fn unregistered_source_route_returns_fastapi_json_404() {
        let handler = brz_http_server::handlers!(; group = probe::dingtalk_jsapi_probe)
            .expect("jsapi-sign probe router");
        let server = brz_http_server::Server::bind("127.0.0.1:0".parse().unwrap(), handler)
            .await
            .expect("bind probe server");
        let address = server.local_addr().expect("local address");
        let serve = tokio::spawn(async move {
            let _ = server.serve_until(std::future::pending::<()>()).await;
        });
        let client = brz_http::Client::builder().build().expect("HTTP client");
        // The recorded requests carry the `url` query the Source never routes
        // on; the unmatched-route 404 is independent of it.
        for path in [
            "/api/auth/dingtalk/jsapi-sign?url=https%3A%2F%2Fapp.example.org%2Fchat",
            "/api/auth/dingtalk/jsapi-sign",
        ] {
            let response = client
                .get(format!("http://{address}{path}"))
                .expect("request")
                .send()
                .await
                .expect("response");
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert_eq!(response.headers()["content-type"], "application/json");
            assert_eq!(
                response.json::<serde_json::Value>().await.unwrap(),
                serde_json::json!({"detail": "Not Found"})
            );
        }
        serve.abort();
    }
}
