// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Common HTTP entry routes: health, chat history, and OIDC callback.
use crate::filters::source_cors;
use crate::http_compat::FastApiError;
use crate::shutdown_state::{Drain, ShutdownState, graceful_timeout};
use crate::socketio_rpc::SocketIoRpc;
use crate::task_store::TaskStore;
use crate::transaction_outcome::{self, Completion};
use brz_http_server::{Bytes, StatusCode};
use brz_mysql::{MysqlService, MysqlTransaction, RequestMysql};
use brz_redis::RedisService;
use serde::Serialize;
#[cfg(test)]
use std::sync::Arc;
use wegent_chat_history::{self as chat_history, chat_repository::ChatHistoryRepository};

/// Mirrors source `startup_check` in
/// Wegent/backend/app/api/endpoints/health.py (registered under /api with no
/// extra prefix): always 200 with {"status":"started"} once the server is up.
#[derive(Serialize)]
struct StartupStatus {
    status: &'static str,
}

#[derive(Serialize)]
struct ShutdownRunning {
    is_shutting_down: bool,
}

#[derive(Serialize)]
struct ShutdownWait {
    status: &'static str,
    message: String,
    active_streams: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    cancelled_streams: Option<usize>,
    waited_seconds: serde_json::Number,
}

#[derive(Serialize)]
struct ShutdownReset {
    status: &'static str,
    message: &'static str,
    was_shutting_down: bool,
}

/// Fixed root response matching `root` in the source app.
const ROOT_BODY: &[u8] = br#"{"name":"Task Manager Backend","version":"1.0.0","api_prefix":"/api","docs_url":"/api/docs","socketio_path":"/socket.io"}"#;

// The main-router endpoints wired inline in the source app factory rather than
// by a feature module (`root`, `startup_check`, `shutdown_status`, internal chat
// history and the OIDC callback). Each is an async free
// function in the default group, injecting the shared application state.

/// GET /. Mirrors `root` in source app/main.py: the app-information endpoint,
/// registered on the FastAPI app rather than under the API prefix.
#[brz_http_server::get("/", api_log = false, access = public)]
async fn root() -> brz_http_server::Response {
    brz_http_server::Response::static_bytes(brz_http_server::StatusCode::OK, ROOT_BODY)
        .content_type("application/json")
}

/// GET /api/startup. The readiness probe path (the migration image and the
/// traffic harness poll it every second), so its requests stay out of the
/// access log the same way `/` does.
#[brz_http_server::get("/api/startup", api_log = false, access = public)]
async fn startup() -> StartupStatus {
    StartupStatus { status: "started" }
}

/// The source readiness probe requires a populated users table.
#[brz_http_server::get("/api/ready", access = public)]
async fn readiness(
    #[inject(mysql)] pool: &MysqlService,
    #[inject(shutdown)] shutdown: &std::sync::Arc<crate::shutdown_state::ShutdownState>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
) -> brz_http_server::Response {
    readiness_response(pool, &mysql, shutdown).await
}

async fn readiness_response(
    mysql: &MysqlService,
    request: &RequestMysql<'_>,
    shutdown: &ShutdownState,
) -> brz_http_server::Response {
    if let Some(elapsed) = shutdown.duration_seconds() {
        let shutdown_duration = elapsed;
        let body = serde_json::json!({
            "status": "shutting_down",
            "message": "Service is shutting down, not accepting new traffic",
            "active_streams": shutdown.active_streams(),
            "shutdown_duration": shutdown_duration,
        });
        return brz_http_server::Response::owned_bytes(
            StatusCode::SERVICE_UNAVAILABLE,
            serde_json::to_vec(&body).unwrap_or_default(),
        )
        .content_type("application/json");
    }

    let (count, lease) = transaction_outcome::run_until_response_in(
        mysql,
        Some(request),
        |tx| {
            Box::pin(async move {
                tx.fetch_optional(USERS_COUNT_QUERY, ())
                    .await
                    .map(Completion::Rollback)
                    .map_err(|error| error.to_string())
            })
        },
        readiness_transaction_error,
    )
    .await;
    let (status, body) = readiness_result(count);
    brz_http_server::Response::owned_bytes(status, lease.hold(body))
        .content_type("application/json")
}

type ReadinessCount = Result<Option<i64>, String>;

fn readiness_transaction_error() -> String {
    "MySQL readiness transaction failed".to_owned()
}

fn readiness_result(count: ReadinessCount) -> (StatusCode, Bytes) {
    let message = match count {
        Ok(Some(count)) if count > 0 => {
            return (StatusCode::OK, Bytes::from_static(br#"{"status":"ready"}"#));
        }
        Ok(Some(_)) => "Database not initialized yet - no users found".to_owned(),
        Ok(None) => {
            "Service not ready: '>' not supported between instances of 'NoneType' and 'int'"
                .to_owned()
        }
        Err(error) => format!("Service not ready: {error}"),
    };
    let body = serde_json::json!({"status": "not_ready", "message": message});
    (
        StatusCode::SERVICE_UNAVAILABLE,
        serde_json::to_vec(&body).unwrap_or_default().into(),
    )
}

/// GET /api/health. Mirrors `health_check` in source
/// app/api/endpoints/health.py: the database-aware liveness probe. A
/// successful `SELECT COUNT(*) FROM users` answers 200
/// `{"status":"healthy","shutting_down":<flag>}`; a database failure is
/// caught by the source's `except` and still answers 200 with the
/// unhealthy payload. The recorded session's trailing `ROLLBACK`s are
/// driver session cleanup that Replay classifies as optional, so no
/// rollback statements are issued here.
#[brz_http_server::get("/api/health", access = public)]
async fn health_check(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(shutdown)] shutdown: &std::sync::Arc<crate::shutdown_state::ShutdownState>,
) -> brz_http_server::Response {
    health_response(mysql, shutdown.is_shutting_down()).await
}

/// Statement shared by the source health and readiness probes.
const USERS_COUNT_QUERY: &str = "SELECT COUNT(*) FROM users";

/// Handler body for `GET /api/health`, generic over the MySQL boundary so
/// the statement and both response branches stay testable without a database.
async fn health_response<M: brz_mysql::Mysql>(
    mysql: &M,
    shutting_down: bool,
) -> brz_http_server::Response {
    // Source `.scalar()` reads the first column positionally and never
    // inspects the value, so only a raised error selects the unhealthy body.
    let result = mysql
        .fetch_optional::<_, _, i64>(USERS_COUNT_QUERY, ())
        .await;
    let body = match result {
        Ok(_) => healthy_body(shutting_down),
        Err(error) => unhealthy_body(&error.to_string()),
    };
    let bytes = serde_json::to_vec(&body).unwrap_or_default();
    brz_http_server::Response::owned_bytes(brz_http_server::StatusCode::OK, bytes)
        .content_type("application/json")
}

/// `{"status":"healthy","shutting_down":<flag>}` with the source field order.
fn healthy_body(shutting_down: bool) -> serde_json::Value {
    serde_json::json!({"status": "healthy", "shutting_down": shutting_down})
}

/// The `except` branch payload; `error` carries `str(e)` of the failure.
fn unhealthy_body(error: &str) -> serde_json::Value {
    serde_json::json!({"status": "unhealthy", "database": "error", "error": error})
}

/// POST /api/health. The source route (`health_check` in
/// app/api/endpoints/health.py:44) declares only `GET`, so Starlette answers
/// every other method with `405 {"detail":"Method Not Allowed"}` plus
/// `Allow: GET` before authentication or any database access. The recorded
/// `POST /api/health` group owns that framework response.
///
/// Starlette's `CORSMiddleware` returns before installing its response wrapper
/// when the request carries no `Origin` header, so the source 405 gains no
/// CORS permissions and no `Vary: Origin`; the gateway boundary varies by
/// origin unconditionally, so the response is rendered through the shared
/// [`crate::filters::source_cors`] helper to keep the source's headers.
#[brz_http_server::post("/api/health", access = public)]
async fn health_method_not_allowed(
    #[header("origin")] origin: Option<&str>,
) -> brz_http_server::Response {
    source_cors(health_method_not_allowed_response(), origin)
}

/// The source framework's method-mismatch response for `/api/health`.
/// `Allow` advertises the source route's only method, not the target
/// router's registered method set.
fn health_method_not_allowed_response() -> brz_http_server::Response {
    brz_http_server::Response::static_bytes(
        brz_http_server::StatusCode::METHOD_NOT_ALLOWED,
        br#"{"detail":"Method Not Allowed"}"#,
    )
    .content_type("application/json")
    .allow("GET")
}

/// GET /api/shutdown/status. Mirrors `shutdown_status` in source
/// app/api/endpoints/health.py, including the cached Socket.IO probe status.
#[brz_http_server::get("/api/shutdown/status", access = public)]
async fn shutdown_status(
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    #[inject(shutdown)] shutdown: &std::sync::Arc<crate::shutdown_state::ShutdownState>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<std::sync::Arc<SocketIoRpc>>,
) -> Result<ShutdownRunning, FastApiError> {
    let ack_ready = socketio_rpc.as_ref().is_none_or(|rpc| rpc.ack_ready());
    shutdown_status_value(shutdown, ack_ready)?;
    // Python still owns part of Socket.IO in hybrid deployments. A successful
    // Rust subscription alone cannot establish readiness of both consumers.
    if let Ok(upstream) = std::env::var("WEGENT_PYTHON_UPSTREAM_URL")
        && std::env::var("WEGENT_RS_PYTHON_FALLBACK_ENABLED").as_deref() != Ok("false")
    {
        let url = format!("{}/health?socketio=true", upstream.trim_end_matches('/'));
        let ready = match attachment_http.get(url) {
            Ok(request) => request
                .timeout(std::time::Duration::from_secs(1))
                .send()
                .await
                .is_ok_and(|response| response.status().is_success()),
            Err(_) => false,
        };
        return shutdown_status_value(shutdown, ready);
    }
    shutdown_status_value(shutdown, true)
}

fn shutdown_status_value(
    shutdown: &ShutdownState,
    ack_ready: bool,
) -> Result<ShutdownRunning, FastApiError> {
    if shutdown.is_shutting_down() {
        Err(shutdown_stopping_error())
    } else if !ack_ready {
        Err(FastApiError::json_body(
            StatusCode::SERVICE_UNAVAILABLE,
            serde_json::json!({"status": "socketio_ack_unavailable", "is_shutting_down": false}),
        ))
    } else {
        Ok(ShutdownRunning {
            is_shutting_down: false,
        })
    }
}

#[derive(Serialize)]
struct ShutdownInitiation {
    status: &'static str,
    message: &'static str,
    active_streams: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    shutdown_duration: Option<f64>,
}

#[brz_http_server::post("/api/shutdown/initiate", access = public)]
async fn initiate_shutdown(
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(shutdown)] shutdown: &std::sync::Arc<crate::shutdown_state::ShutdownState>,
) -> Result<ShutdownInitiation, FastApiError> {
    let mut result = initiate_shutdown_value(shutdown, redis.as_ref()).await;
    if let Some(elapsed) = result.shutdown_duration {
        result.shutdown_duration = Some(elapsed);
    }
    Ok(result)
}

async fn initiate_shutdown_value(
    shutdown: &ShutdownState,
    redis: Option<&RedisService>,
) -> ShutdownInitiation {
    let (first, start) = shutdown.start_and_publish(redis, false).await;
    ShutdownInitiation {
        status: if first {
            "shutdown_initiated"
        } else {
            "already_shutting_down"
        },
        message: if first {
            "Graceful shutdown initiated. /ready will now return 503."
        } else {
            "Shutdown was already initiated"
        },
        active_streams: shutdown.active_streams(),
        shutdown_duration: if first {
            None
        } else {
            Some(start.elapsed().as_secs_f64())
        },
    }
}

#[brz_http_server::post("/api/shutdown/wait", access = public)]
async fn wait_for_shutdown(
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(shutdown)] shutdown: &std::sync::Arc<crate::shutdown_state::ShutdownState>,
) -> Result<ShutdownWait, FastApiError> {
    let mut result = wait_for_shutdown_value(shutdown, redis.as_ref(), graceful_timeout()).await;
    if result.waited_seconds.is_f64() {
        let elapsed = result.waited_seconds.as_f64().unwrap();
        result.waited_seconds =
            serde_json::Number::from_f64(elapsed).ok_or_else(FastApiError::internal)?;
    }
    Ok(result)
}

async fn wait_for_shutdown_value(
    state: &ShutdownState,
    redis: Option<&RedisService>,
    timeout: u64,
) -> ShutdownWait {
    match state.drain(redis, timeout, false).await {
        Drain::Empty => ShutdownWait {
            status: "completed",
            message: "No active streams, shutdown can proceed immediately".into(),
            active_streams: 0,
            cancelled_streams: None,
            waited_seconds: 0.into(),
        },
        Drain::Completed(elapsed) => ShutdownWait {
            status: "completed",
            message: "All streams completed successfully".into(),
            active_streams: 0,
            cancelled_streams: None,
            waited_seconds: serde_json::Number::from_f64(elapsed).expect("finite duration"),
        },
        Drain::Timeout { remaining, elapsed } => ShutdownWait {
            status: "timeout",
            message: format!(
                "Timeout reached after {timeout}s. Cancelled {remaining} remaining streams."
            ),
            active_streams: remaining,
            cancelled_streams: Some(remaining),
            waited_seconds: serde_json::Number::from_f64(elapsed).expect("finite duration"),
        },
    }
}

#[brz_http_server::post("/api/shutdown/reset", access = public)]
async fn reset_shutdown(
    #[inject(shutdown)] shutdown: &std::sync::Arc<crate::shutdown_state::ShutdownState>,
) -> Result<ShutdownReset, FastApiError> {
    reset_shutdown_value(shutdown).await
}

async fn reset_shutdown_value(state: &ShutdownState) -> Result<ShutdownReset, FastApiError> {
    Ok(ShutdownReset {
        status: "reset_complete",
        message: "Shutdown state reset. /ready will now return 200.",
        was_shutting_down: state.reset().await.ok_or_else(shutdown_stopping_error)?,
    })
}

/// GET /api/internal/chat/history/{session_id}.
#[brz_http_server::get("/api/internal/chat/history/:session_id")]
async fn chat_history(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(task_store)] task_store: &std::sync::Arc<dyn TaskStore>,
    #[inject(external_playback)] external_playback: &std::sync::Arc<
        dyn crate::ExternalPlaybackResolver,
    >,
    #[inject(internal_chat)] internal_chat: &crate::config::InternalChatConfig,
    session_id: &str,
    #[auth] _service: crate::internal_auth::InternalService,
    query: brz_http_server::Query<chat_history::HistoryQuery>,
) -> Result<chat_history::HistoryResponse, FastApiError> {
    let repository = ChatHistoryRepository::new(mysql, task_store.as_ref());
    chat_history::get_chat_history_value(
        &repository,
        external_playback.as_ref(),
        internal_chat,
        session_id,
        &query,
    )
    .await
}

/// The source's 503 shutdown payload rendered with its field order.
fn shutdown_stopping_error() -> FastApiError {
    FastApiError::json_body(
        brz_http_server::StatusCode::SERVICE_UNAVAILABLE,
        serde_json::json!({
            "status": "shutting_down",
            "message": "Service is shutting down, not accepting new traffic",
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn initiate_shutdown_reports_duration_only_on_repeat() {
        let state = ShutdownState::default();
        let first = initiate_shutdown_value(&state, None).await;
        assert_eq!(
            serde_json::to_value(first).unwrap(),
            serde_json::json!({
                "status": "shutdown_initiated",
                "message": "Graceful shutdown initiated. /ready will now return 503.",
                "active_streams": 0
            })
        );
        assert!(shutdown_status_value(&state, true).is_err());
        let second = initiate_shutdown_value(&state, None).await;
        assert_eq!(second.status, "already_shutting_down");
        assert!(second.shutdown_duration.is_some());
    }

    #[test]
    fn startup_check_body_matches_source() {
        let body = serde_json::to_string(&StartupStatus { status: "started" }).unwrap();
        assert_eq!(body, r#"{"status":"started"}"#);
    }

    #[test]
    fn root_body_matches_source() {
        assert_eq!(
            ROOT_BODY,
            r#"{"name":"Task Manager Backend","version":"1.0.0","api_prefix":"/api","docs_url":"/api/docs","socketio_path":"/socket.io"}"#
                .as_bytes()
        );
    }

    #[test]
    fn shutdown_status_returns_false_while_running() {
        let state = ShutdownState::default();
        let Ok(value) = shutdown_status_value(&state, true) else {
            panic!("shutdown status must be Ok while running");
        };
        let body = serde_json::to_string(&value).unwrap();
        assert_eq!(body, r#"{"is_shutting_down":false}"#);
    }

    #[test]
    fn shutdown_status_reports_ack_failure_until_shutdown_starts() {
        let state = ShutdownState::default();
        let Err(ack_error) = shutdown_status_value(&state, false) else {
            panic!("shutdown status must report an unavailable acknowledgement path");
        };
        assert_eq!(ack_error.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            ack_error.body_json().to_string(),
            r#"{"status":"socketio_ack_unavailable","is_shutting_down":false}"#
        );
        assert!(state.initiate());
        let Err(shutdown_error) = shutdown_status_value(&state, false) else {
            panic!("shutdown status must report graceful shutdown");
        };
        assert_eq!(shutdown_error.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            shutdown_error.body_json().to_string(),
            r#"{"status":"shutting_down","message":"Service is shutting down, not accepting new traffic"}"#
        );
    }

    #[tokio::test]
    async fn shutdown_wait_body_matches_source() {
        let state = Arc::new(ShutdownState::default());
        let value = wait_for_shutdown_value(&state, None, 30).await;
        let body = serde_json::to_string(&value).unwrap();
        assert_eq!(
            body,
            r#"{"status":"completed","message":"No active streams, shutdown can proceed immediately","active_streams":0,"waited_seconds":0}"#
        );
        // The second call takes the source's "already initiated" path and
        // still renders the same completed body.
        let body = serde_json::to_string(&wait_for_shutdown_value(&state, None, 30).await).unwrap();
        assert_eq!(
            body,
            r#"{"status":"completed","message":"No active streams, shutdown can proceed immediately","active_streams":0,"waited_seconds":0}"#
        );
    }

    #[test]
    fn shutdown_routes_are_registered_once_with_source_methods() {
        use brz_http_server::__private::inventory;
        let mut paths: Vec<_> = inventory::iter::<crate::__http_registry_http_apis::Entry>()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|route| route.path.starts_with("/api/shutdown/"))
            .map(|route| (route.path, route.methods))
            .collect();
        paths.sort();
        const GET: u16 = 1 << 1;
        const POST: u16 = 1 << 5;
        assert_eq!(
            paths,
            [
                ("/api/shutdown/initiate", POST),
                ("/api/shutdown/reset", POST),
                ("/api/shutdown/status", GET),
                ("/api/shutdown/wait", POST),
            ]
        );
    }

    #[tokio::test]
    async fn shutdown_tracks_new_streams_and_retries_until_last_drop() {
        let state = Arc::new(ShutdownState::default());
        let first = state.register(1);
        let retry = state.register(1);
        assert_eq!(
            initiate_shutdown_value(&state, None).await.active_streams,
            1
        );
        let wait = wait_for_shutdown_value(&state, None, 60);
        tokio::pin!(wait);
        assert!(futures_util::poll!(&mut wait).is_pending());
        let late = state.register(2);
        drop(first);
        assert_eq!(state.active_streams(), 2);
        drop(retry);
        assert!(futures_util::poll!(&mut wait).is_pending());
        drop(late);
        let result = wait.await;
        assert_eq!(result.message, "All streams completed successfully");
        assert_eq!(result.active_streams, 0);
        assert!(result.cancelled_streams.is_none());
    }

    #[tokio::test]
    async fn shutdown_reset_separates_cycles_and_preserves_termination() {
        let state = Arc::new(ShutdownState::default());
        let _active = state.register(91);
        let old_wait = wait_for_shutdown_value(&state, None, 60);
        tokio::pin!(old_wait);
        assert!(futures_util::poll!(&mut old_wait).is_pending());
        assert!(!state.is_terminating());
        let Ok(reset) = reset_shutdown_value(&state).await else {
            panic!()
        };
        assert_eq!(
            serde_json::to_value(reset).unwrap(),
            serde_json::json!({
                "status": "reset_complete",
                "message": "Shutdown state reset. /ready will now return 200.",
                "was_shutting_down": true,
            })
        );
        assert!(shutdown_status_value(&state, true).is_ok());
        assert!(state.duration_seconds().is_none());
        assert_eq!(state.reset().await, Some(false));
        initiate_shutdown_value(&state, None).await;
        assert_eq!(old_wait.await.status, "completed");
        let result = wait_for_shutdown_value(&state, None, 0).await;
        assert_eq!(result.status, "timeout");
        assert_eq!(
            result.message,
            "Timeout reached after 0s. Cancelled 1 remaining streams."
        );
        assert_eq!(result.active_streams, 1);
        assert_eq!(result.cancelled_streams, Some(1));
        state.drain(None, 0, true).await;
        let Err(error) = reset_shutdown_value(&state).await else {
            panic!()
        };
        assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(state.is_shutting_down());
    }

    #[test]
    fn health_routes_are_registered_in_the_public_group() {
        use brz_http_server::__private::inventory;
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;
        const POST: u16 = 1 << 5;
        let methods: Vec<_> = inventory::iter::<crate::__http_registry_http_apis::Entry>()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|route| route.path == "/api/health")
            .map(|route| route.methods)
            .collect();
        assert_eq!(methods.len(), 2, "GET and POST /api/health are registered");
        assert!(methods.iter().any(|bits| bits & GET != 0), "GET missing");
        assert!(methods.iter().any(|bits| bits & POST != 0), "POST missing");
    }

    #[test]
    fn readiness_get_handler_is_registered() {
        use brz_http_server::__private::inventory;
        const PATH: &str = "/api/ready";
        const GET: u16 = 1 << 1;

        assert!(
            inventory::iter::<crate::__http_registry_http_apis::Entry>()
                .flat_map(|entry| (entry.0.routes)())
                .any(|route| route.path == PATH && route.methods == GET)
        );
    }

    #[tokio::test]
    async fn readiness_checks_the_user_count() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value};

        for (count, status, body) in [
            (1, StatusCode::OK, br#"{"status":"ready"}"#.as_slice()),
            (
                0,
                StatusCode::SERVICE_UNAVAILABLE,
                br#"{"status":"not_ready","message":"Database not initialized yet - no users found"}"#,
            ),
        ] {
            let fixture = MysqlRows::start(move |_| vec![("COUNT(*)", Value::I64(count))]).await;
            let context = brz_http_server::Context::request();
            let mysql = fixture.mysql.with_ctx(&context);
            let response = readiness_response(&fixture.mysql, &mysql, &ShutdownState::default()).await;
            assert_eq!(response.status(), status);
            assert_eq!(response_body(&response), body);
            assert_eq!(response.body().content_length(), Some(body.len() as u64));
            assert_eq!(fixture.queries(), ["SELECT COUNT(*) FROM users"]);
            assert_eq!(fixture.mysql.pool_stats().idle, 0);
            drop(response);
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                while fixture.mysql.pool_stats().idle == 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("readiness must release the MySQL lease after the response is dropped");
        }
    }

    #[tokio::test]
    async fn readiness_transaction_keeps_the_request_and_task_identity() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
        let fixture = MysqlRows::start(|_| vec![("COUNT(*)", Value::I64(1))]).await;
        for _ in 0..2 {
            let context = brz_http_server::Context::request();
            let mysql = fixture.mysql.with_ctx(&context);
            let (ids, lease) = transaction_outcome::run_until_response_in(
                &fixture.mysql,
                Some(&mysql),
                |tx| {
                    Box::pin(async move {
                        let ctx = tx.context();
                        Ok(Completion::Rollback((ctx.request_id(), ctx.task_id())))
                    })
                },
                readiness_transaction_error,
            )
            .await;
            assert_eq!(ids.unwrap(), (context.request_id(), context.task_id()));
            drop(lease);
        }
    }

    #[tokio::test]
    async fn readiness_uses_source_failure_status_and_skips_mysql_during_shutdown() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value};

        let shutdown = Arc::new(ShutdownState::default());
        let _stream = shutdown.register(12);
        let fixture = MysqlRows::start(|_| vec![("COUNT(*)", Value::Null)]).await;
        let response = readiness_response(
            &fixture.mysql,
            &fixture.mysql.with_ctx(&brz_http_server::Context::request()),
            &shutdown,
        )
        .await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body: serde_json::Value = serde_json::from_slice(response_body(&response)).unwrap();
        assert_eq!(body["status"], "not_ready");
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .starts_with("Service not ready: ")
        );
        drop(response);

        assert!(shutdown.initiate());
        let response = readiness_response(
            &fixture.mysql,
            &fixture.mysql.with_ctx(&brz_http_server::Context::request()),
            &shutdown,
        )
        .await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body: serde_json::Value = serde_json::from_slice(response_body(&response)).unwrap();
        assert_eq!(body["status"], "shutting_down");
        assert_eq!(
            body["message"],
            "Service is shutting down, not accepting new traffic"
        );
        assert_eq!(body["active_streams"], 1);
        assert!(body["shutdown_duration"].as_f64().unwrap() >= 0.0);
        assert_eq!(fixture.queries(), ["SELECT COUNT(*) FROM users"]);
    }

    fn response_body(response: &brz_http_server::Response) -> &[u8] {
        match response.body() {
            brz_http_server::ResponseBody::Static(body) => body,
            brz_http_server::ResponseBody::Owned(body) => body.as_ref(),
            body => panic!("unexpected response body: {body:?}"),
        }
    }

    #[test]
    fn health_post_response_is_the_source_method_not_allowed_body() {
        let response = health_method_not_allowed_response();
        assert_eq!(
            response.status(),
            brz_http_server::StatusCode::METHOD_NOT_ALLOWED
        );
        match response.body() {
            brz_http_server::ResponseBody::Static(bytes) => {
                assert_eq!(*bytes, br#"{"detail":"Method Not Allowed"}"#);
            }
            other => panic!("unexpected response body: {other:?}"),
        }
    }

    /// Starlette's `CORSMiddleware` bypasses a request without an `Origin`
    /// header, so the recorded 405 gains no `Vary: Origin`; a cross-origin
    /// request keeps the configured gateway policy.
    #[test]
    fn health_post_cors_follows_the_source_origin_bypass() {
        let headerless = source_cors(health_method_not_allowed_response(), None);
        assert_eq!(
            headerless.cors_policy(),
            brz_http_server::ResponseCors::Skip
        );
        let cross_origin = source_cors(
            health_method_not_allowed_response(),
            Some("https://app.example"),
        );
        assert_eq!(
            cross_origin.cors_policy(),
            brz_http_server::ResponseCors::Apply
        );
    }

    // A dedicated test group (separate from the crate's real `http_apis`
    // group) so the probe's route does not collide with the real handler.
    mod health_probe {
        brz_http_server::registry!(group = health_probe, dependencies());
    }

    #[brz_http_server::post(
        "/api/health",
        group = health_probe::health_probe,
        access = public
    )]
    async fn probe_health_post(
        #[header("origin")] origin: Option<&str>,
    ) -> brz_http_server::Response {
        source_cors(health_method_not_allowed_response(), origin)
    }

    /// Drives the registered route over a real socket so the status, `Allow`
    /// header, body, and the absence of gateway CORS variance are asserted
    /// exactly as the runtime renders them. The recorded source request
    /// (`recording 20261111045050`, all three `/api/health` POST cases) carries
    /// no `Origin` header and the recorded 405 carries no `Vary`.
    #[tokio::test]
    async fn health_post_renders_405_with_allow_get_over_http() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let handler =
            brz_http_server::handlers!(; group = health_probe::health_probe).expect("probe router");
        let server = brz_http_server::Server::bind("127.0.0.1:0".parse().unwrap(), handler)
            .await
            .expect("bind test server");
        let address = server.local_addr().expect("local address");
        let serve = tokio::spawn(async move {
            let _ = server.serve_until(std::future::pending::<()>()).await;
        });
        let mut client = tokio::net::TcpStream::connect(address)
            .await
            .expect("connect");
        client
            .write_all(
                b"POST /api/health HTTP/1.1\r\n\
                  Host: localhost\r\nConnection: close\r\n\r\n",
            )
            .await
            .expect("send");
        let mut raw = Vec::new();
        client.read_to_end(&mut raw).await.expect("read");
        serve.abort();
        let raw = String::from_utf8_lossy(&raw);
        assert!(raw.starts_with("HTTP/1.1 405"), "{raw}");
        assert!(raw.to_ascii_lowercase().contains("allow: get"), "{raw}");
        assert!(raw.contains(r#"{"detail":"Method Not Allowed"}"#), "{raw}");
        assert!(
            !raw.to_ascii_lowercase().contains("vary:"),
            "a headerless request keeps the source's missing Vary: Origin: {raw}"
        );
        assert!(
            !raw.to_ascii_lowercase().contains("access-control-"),
            "a headerless request grants no CORS permissions: {raw}"
        );
    }

    /// The recorded response body of `api-health/5f47f84b` (recording
    /// 20261016030056): 200 with the healthy payload while running.
    #[test]
    fn health_bodies_match_source() {
        assert_eq!(
            healthy_body(false).to_string(),
            r#"{"status":"healthy","shutting_down":false}"#
        );
        assert_eq!(
            unhealthy_body("MySQL connection acquisition timed out").to_string(),
            r#"{"status":"unhealthy","database":"error","error":"MySQL connection acquisition timed out"}"#
        );
    }

    /// `KindQueryCapture` answers an empty row set. Source `.scalar()` treats
    /// an executed statement without rows as healthy, so the probe pins both
    /// the issued statement and the still-200 healthy render.
    #[tokio::test]
    async fn health_check_issues_the_source_liveness_statement() {
        let capture = crate::sql_test_support::KindQueryCapture::default();
        let response = health_response(&capture, false).await;
        let queries = capture.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].sql, "SELECT COUNT(*) FROM users");
        assert_eq!(queries[0].args, 0);
        assert_eq!(response.status(), brz_http_server::StatusCode::OK);
        let brz_http_server::ResponseBody::Owned(body) = response.body() else {
            panic!("health renders an owned JSON body");
        };
        assert_eq!(
            body.as_ref(),
            br#"{"status":"healthy","shutting_down":false}"#.as_slice()
        );
    }
}
