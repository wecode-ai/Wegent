// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! FastAPI's default routing responses for requests the router cannot match.
//!
//! The source service is FastAPI/Starlette: a path that matches no route
//! receives `404 {"detail":"Not Found"}`, and a known path with an
//! unsupported method receives `405 {"detail":"Method Not Allowed"}` plus an
//! `Allow` header (recorded `GET /api/auth/logout` and `GET /api/auth/login`
//! cases of run 20260908120415; no `/auth/logout` route exists in
//! `Wegent/backend/app/api/endpoints/auth.py`, so the framework default
//! renders the response). The platform router's built-in unmatched responses
//! carry empty bodies, so the fully composed router is wrapped once at the
//! listener root and every unmatched request is rendered like the source.
use crate::{FastApiError, LogRequestId};
use brz_http_server::{ApiMetrics, Handler, IntoHttpError, Request, Response, StatusCode};
use brz_http_server::{Context, FromHeader, Header};
use std::sync::Arc;

tokio::task_local! {
    static REQUEST_LOG: (Context, Option<Arc<str>>);
}

/// Snapshot correlation data while the handler is being polled. The HTTP
/// server can drop the handler after leaving the request's task-local scope.
pub fn request_log_context() -> Option<(Context, Option<Arc<str>>)> {
    REQUEST_LOG.try_with(Clone::clone).ok()
}

/// Scope only diagnostics, independently of the optional replay runtime.
pub async fn with_request_log_context<F: Future>(
    context: &Context,
    header: Option<&[u8]>,
    future: F,
) -> F::Output {
    let id = header
        .and_then(|value| LogRequestId::from_header(value).ok()?.0)
        .map(Arc::from);
    REQUEST_LOG.scope((context.clone(), id), future).await
}

// Share the existing CORS header pass and preserve Request::header's
// first-match semantics even when the first request ID is invalid.
fn origin_and_request_id<'a>(headers: &[Header<'a>]) -> (bool, Option<&'a [u8]>) {
    let mut has_origin = false;
    let mut request_id = None;
    for header in headers {
        if !has_origin && header.name.eq_ignore_ascii_case("origin") {
            has_origin = true;
        } else if request_id.is_none() && header.name.eq_ignore_ascii_case("x-request-id") {
            request_id = Some(header.value);
        }
        if has_origin && request_id.is_some() {
            break;
        }
    }
    (has_origin, request_id)
}

/// Standard method bit order shared with the platform router's bitset.
const METHODS: [&str; 7] = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"];

/// Starlette uses the first partial match, while a method bitmap loses
/// registration order. Preserve the declaration order of the resource
/// routers, including literals declared before a parameter.
fn first_method(path: &str) -> Option<&'static str> {
    let path = path.strip_prefix("/api/")?;
    let path = path.split('/').collect::<Vec<_>>();
    if path.contains(&"") {
        return None;
    }
    Some(match path.as_slice() {
        ["projects" | "tasks"] | ["v1", "projects" | "workspaces"] => "POST",
        ["projects", "git-workspace" | "archive-chats"] | ["models", "batch"] => "POST",
        ["tasks", _] => "POST",
        ["v1", "projects", _] => "PATCH",
        ["devices", "online"] => "GET",
        ["devices", _] => "DELETE",
        ["agents" | "models"]
        | ["agents" | "models" | "projects", _]
        | ["v1", "devices" | "models" | "conversations"]
        | ["v1", "workspaces" | "conversations", _] => "GET",
        _ => return None,
    })
}

/// A plain OPTIONS probe can identify a Source resource before all verbs
/// are migrated. Leave other unmatched requests visible as missing routes.
fn allowed_methods(path: &str, method: &str, allowed: u16) -> Option<String> {
    // The Sites router declares PUT before PATCH and DELETE. Only the
    // unsupported verbs use this partial match. Keep missing business
    // methods available to the migration fallback.
    if let Some(site) = path.strip_prefix("/api/sites/")
        && !site.is_empty()
        && !site.contains('/')
        && site != "app-types"
    {
        return match method {
            "PUT" | "PATCH" | "DELETE" => None,
            _ => Some("PUT".into()),
        };
    }
    // FastAPI exposes only /{response_id}/cancel below this prefix.
    // Registered Rust methods have already dispatched before this fallback.
    if path == "/api/v1/responses"
        || path
            .strip_prefix("/api/v1/responses/")
            .is_some_and(|id| !id.is_empty() && !id.contains('/'))
    {
        return None;
    }
    if method == "OPTIONS" {
        if matches!(path, "/api/devices" | "/api/sessions") {
            return None;
        }
        if let Some(first) = first_method(path) {
            return Some(first.into());
        }
    }
    if allowed == 0 {
        return None;
    }
    let methods = METHODS
        .into_iter()
        .enumerate()
        .filter(|(index, _)| allowed & (1 << index) != 0)
        .map(|(_, method)| method);
    if let Some(first) = first_method(path)
        && methods.clone().any(|m| m == first)
    {
        return Some(first.into());
    }
    Some(methods.collect::<Vec<_>>().join(", "))
}

/// Serves FastAPI's default JSON bodies for requests the inner router cannot
/// dispatch and delegates everything else to it unchanged.
pub struct FastApiFallback<H> {
    inner: H,
}

impl<H> FastApiFallback<H> {
    /// Wraps the fully composed application router served by the listener.
    #[must_use]
    pub fn new(inner: H) -> Self {
        Self { inner }
    }
}

impl<A, H> Handler<A> for FastApiFallback<H>
where
    A: Send + Sync + 'static,
    H: Handler<A>,
{
    fn register_metrics(&self) {
        self.inner.register_metrics();
    }

    fn route_metrics(&self, path: &str, method: &str) -> Option<(usize, ApiMetrics)> {
        self.inner.route_metrics(path, method)
    }

    fn prepare<'p>(
        &self,
        path: &'p str,
        method: &str,
    ) -> brz_http_server::__private::PreparedRoute<'p> {
        self.inner.prepare(path, method)
    }

    async fn call<'a>(&'a self, request: Request<'a>, authenticator: &'a A) -> Response {
        let prepared = self.inner.prepare(request.path(), request.method());
        self.call_prepared(request, authenticator, &prepared).await
    }

    async fn call_prepared<'a>(
        &'a self,
        request: Request<'a>,
        authenticator: &'a A,
        prepared: &'a brz_http_server::__private::PreparedRoute<'_>,
    ) -> Response {
        let path = request.path();
        let method = request.method();
        // The source's FastAPI `CORSMiddleware` (`app/main.py:914-921`) returns
        // before adding any header, including `Vary: Origin`, when the request
        // carries no `Origin`; [`source_cors`] renders that case outside the
        // gateway boundary, which varies by origin unconditionally.
        if prepared.is_matched() {
            let (has_origin, request_id) = origin_and_request_id(request.headers());
            return source_cors(
                with_request_log_context(
                    request.context(),
                    request_id,
                    self.inner.call_prepared(request, authenticator, prepared),
                )
                .await,
                !has_origin,
            );
        }
        let headerless = request.header("origin").is_none();
        let Some(allow) = allowed_methods(path, method, prepared.allowed_methods()) else {
            return source_cors(
                FastApiError::detail(StatusCode::NOT_FOUND, "Not Found")
                    .into_http_error(request.response_arena()),
                headerless,
            );
        };
        let mut error = FastApiError::detail(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed");
        error = error.with_header("allow", allow);
        source_cors(error.into_http_error(request.response_arena()), headerless)
    }
}

/// The source's FastAPI `CORSMiddleware` (`backend/app/main.py:914-921`) returns
/// before rendering any header, including `Vary: Origin`, when the request
/// carries no `Origin`. The gateway boundary varies by origin unconditionally,
/// so a headerless response must opt out to keep the source's headers.
pub(super) fn source_cors(response: Response, headerless: bool) -> Response {
    if headerless {
        response.without_cors()
    } else {
        response
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpStream;

    #[test]
    fn repeated_request_ids_preserve_the_first_value_before_origin() {
        let headers = [
            Header {
                name: "X-Request-ID",
                value: b"",
            },
            Header {
                name: "x-request-id",
                value: b"replacement",
            },
            Header {
                name: "Origin",
                value: b"https://app.example",
            },
        ];
        assert_eq!(
            origin_and_request_id(&headers),
            (true, Some(b"".as_slice()))
        );
    }

    // A dedicated test group (separate from the crate's real `http_apis`
    // group) so the probe's `/api/startup` route does not collide with the
    // real startup endpoint during the test build.
    mod probe {
        brz_http_server::registry!(group = fallback_probe, dependencies());
    }

    #[brz_http_server::get("/api/startup", group = probe::fallback_probe, access = public)]
    async fn startup() -> &'static str {
        "ok"
    }

    #[brz_http_server::get("/api/quiet", api_log = false, group = probe::fallback_probe, access = public)]
    async fn quiet() -> &'static str {
        "ok"
    }

    /// Drives the wrapped router over a real `http-server` socket so status,
    /// headers, and body are asserted exactly as the runtime renders them.
    async fn serve(request: &str) -> String {
        serve_with_cors(request, brz_http_server::ServerConfig::default()).await
    }

    /// Drives the wrapped router with an explicit listener config, so a test
    /// can install the public CORS boundary the gateway applies.
    async fn serve_with_cors(request: &str, config: brz_http_server::ServerConfig) -> String {
        let handler = brz_http_server::handlers!(
            ;
            group = probe::fallback_probe
        )
        .expect("probe router");
        let server = brz_http_server::Server::bind_with_config(
            "127.0.0.1:0".parse().unwrap(),
            FastApiFallback::new(std::sync::Arc::new(handler)),
            config,
        )
        .await
        .expect("bind test server");
        let address = server.local_addr().expect("local address");
        let serve = tokio::spawn(async move {
            let _ = server.serve_until(std::future::pending::<()>()).await;
        });
        let mut client = TcpStream::connect(address).await.expect("connect");
        client.write_all(request.as_bytes()).await.expect("send");
        let mut raw = Vec::new();
        client.read_to_end(&mut raw).await.expect("read");
        serve.abort();
        String::from_utf8_lossy(&raw).into_owned()
    }

    fn body_of(raw: &str) -> &str {
        raw.split_once("\r\n\r\n").map_or("", |(_, body)| body)
    }

    fn header_of<'a>(raw: &'a str, name: &str) -> &'a str {
        raw.lines()
            .find(|line| line.to_ascii_lowercase().starts_with(name))
            .map_or("", |line| line[name.len()..].trim())
    }

    #[tokio::test]
    async fn unmatched_path_renders_fastapi_not_found_body() {
        let raw = serve(
            "GET /api/auth/logout HTTP/1.1\r\n\
             Host: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(raw.starts_with("HTTP/1.1 404"));
        assert_eq!(body_of(&raw), r#"{"detail":"Not Found"}"#);
        assert_eq!(header_of(&raw, "content-type:"), "application/json");
    }

    #[tokio::test]
    async fn unmatched_method_renders_fastapi_method_not_allowed_body() {
        // A known path with an unsupported method: FastAPI answers 405 with
        // the `Allow` header and the default JSON body.
        let raw = serve(
            "POST /api/startup HTTP/1.1\r\n\
             Host: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(raw.starts_with("HTTP/1.1 405"));
        assert_eq!(body_of(&raw), r#"{"detail":"Method Not Allowed"}"#);
        assert_eq!(header_of(&raw, "allow:"), "GET");
        assert_eq!(header_of(&raw, "content-type:"), "application/json");
    }

    #[tokio::test]
    async fn matched_route_is_delegated_unchanged() {
        let raw = serve(
            "GET /api/startup HTTP/1.1\r\n\
             Host: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(raw.starts_with("HTTP/1.1 200"));
        assert_eq!(body_of(&raw), r#""ok""#);
    }

    #[test]
    fn preserves_the_inner_route_api_log_setting() {
        let handler =
            brz_http_server::handlers!(; group = probe::fallback_probe).expect("probe router");
        let handler = FastApiFallback::new(handler);
        let prepared = handler.prepare("/api/quiet", "GET");
        assert!(!prepared.api_log());
    }

    #[test]
    fn source_cors_opts_a_headerless_response_out_of_origin_variance() {
        // Starlette returns before adding any header when `Origin` is absent.
        assert_eq!(
            source_cors(Response::empty(StatusCode::OK), true).cors_policy(),
            brz_http_server::ResponseCors::Skip
        );
    }

    #[test]
    fn source_cors_keeps_origin_variance_when_the_request_carries_an_origin() {
        assert_eq!(
            source_cors(Response::empty(StatusCode::OK), false).cors_policy(),
            brz_http_server::ResponseCors::Apply
        );
    }

    fn cors_config() -> brz_http_server::ServerConfig {
        brz_http_server::ServerConfig {
            cors: Some(brz_http_server::Cors::permissive()),
            export_cors_policy: true,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn headerless_matched_route_renders_without_vary() {
        let raw = serve_with_cors(
            "GET /api/startup HTTP/1.1\r\n\
             Host: localhost\r\nConnection: close\r\n\r\n",
            cors_config(),
        )
        .await;
        assert!(raw.starts_with("HTTP/1.1 200"));
        assert_eq!(header_of(&raw, "vary:"), "");
        assert_eq!(header_of(&raw, "access-control-allow-origin:"), "");
    }

    #[tokio::test]
    async fn matched_route_with_an_origin_keeps_source_vary() {
        let raw = serve_with_cors(
            "GET /api/startup HTTP/1.1\r\n\
             Host: localhost\r\nOrigin: https://app.example\r\nConnection: close\r\n\r\n",
            cors_config(),
        )
        .await;
        assert!(raw.starts_with("HTTP/1.1 200"));
        assert_eq!(header_of(&raw, "vary:"), "Origin");
    }

    #[tokio::test]
    async fn options_uses_source_registration_order_without_making_handlers() {
        for (path, method) in [
            ("/api/models", "GET"),
            ("/api/models/example", "GET"),
            ("/api/models/batch", "POST"),
            ("/api/tasks", "POST"),
            ("/api/projects", "POST"),
            ("/api/v1/projects/17", "PATCH"),
            ("/api/v1/workspaces", "POST"),
            ("/api/devices/test", "DELETE"),
        ] {
            let raw = serve(&format!(
                "OPTIONS {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
            ))
            .await;
            assert!(raw.starts_with("HTTP/1.1 405"), "{path}");
            assert_eq!(header_of(&raw, "allow:"), method);
            assert_eq!(body_of(&raw), r#"{"detail":"Method Not Allowed"}"#);
        }
        for (verb, path) in [
            ("GET", "/api/models"),
            ("GET", "/api/auth/dingtalk/jsapi-sign?url=example"),
            ("POST", "/api/auth/dingtalk/login"),
            ("OPTIONS", "/api/models/"),
            ("OPTIONS", "/api/models/a/extra"),
        ] {
            let raw = serve(&format!(
                "{verb} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
            ))
            .await;
            assert!(raw.starts_with("HTTP/1.1 404"), "{path}");
            assert_eq!(body_of(&raw), r#"{"detail":"Not Found"}"#);
        }
    }

    #[tokio::test]
    async fn sites_partial_match_keeps_source_order_and_missing_business_verbs() {
        for method in ["GET", "POST"] {
            let raw = serve(&format!(
                "{method} /api/sites/example HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
            )).await;
            assert!(raw.starts_with("HTTP/1.1 405"));
            assert_eq!(header_of(&raw, "allow:"), "PUT");
            assert!(raw.ends_with(r#"{"detail":"Method Not Allowed"}"#));
        }
        let patch = 1 << 4;
        assert_eq!(
            allowed_methods("/api/sites/example", "POST", patch).as_deref(),
            Some("PUT")
        );
        for method in ["PUT", "PATCH", "DELETE"] {
            assert_eq!(allowed_methods("/api/sites/example", method, patch), None);
        }
        assert_eq!(allowed_methods("/api/sites/example/access", "GET", 0), None);
        assert_eq!(
            allowed_methods("/api/sites/app-types", "POST", 2).as_deref(),
            Some("GET")
        );
    }

    #[test]
    fn first_partial_match_keeps_the_registered_method() {
        let get = 1 << 1;
        let post = 1 << 5;
        assert_eq!(
            allowed_methods("/api/models", "PUT", get | post).as_deref(),
            Some("GET")
        );
        assert_eq!(
            allowed_methods("/api/tasks", "DELETE", get | post).as_deref(),
            Some("POST")
        );
        assert_eq!(
            allowed_methods("/api/tasks", "DELETE", get).as_deref(),
            Some("GET")
        );
        assert_eq!(
            allowed_methods("/api/tasks/1/notes", "DELETE", get | post).as_deref(),
            Some("GET, POST")
        );
    }

    #[test]
    fn response_inventory_distinguishes_unknown_resources_from_cancel() {
        let post = 1 << 5;
        assert_eq!(
            allowed_methods("/api/v1/responses/example", "POST", 2),
            None
        );
        assert_eq!(
            allowed_methods("/api/v1/responses/example/cancel", "GET", post).as_deref(),
            Some("POST")
        );
        for path in ["/api/devices", "/api/sessions", "/api/v1/responses"] {
            assert_eq!(allowed_methods(path, "OPTIONS", post), None);
        }
        assert_eq!(
            allowed_methods("/api/v1/responses/example", "OPTIONS", 2),
            None
        );
        assert_eq!(
            allowed_methods("/api/v1/responses/example/cancel", "OPTIONS", post).as_deref(),
            Some("POST")
        );
        for method in ["HEAD", "GET", "PUT", "DELETE", "PATCH"] {
            assert_eq!(allowed_methods("/api/v1/responses", method, post), None);
        }
    }
}
