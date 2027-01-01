// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::env;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use brz_http_server::HandlerExt;
use http::{Method, Uri};
use tracing::info;

use crate::filters::{
    FastApiCorsFilter, RequestIdFilter, SourceCorsFilter, gateway_cors, server_config,
};
use crate::{Application, BoxError, Gateway, OriginService, RouteTable, RustApi, bind, serve};

mod group_members;
#[cfg(test)]
mod routes;
#[cfg(test)]
mod runtime_tests;

// More specific member DELETEs precede generic group paths in FastAPI.
fn legacy_group_delete(method: &Method, path: &str) -> bool {
    method == Method::DELETE
        && path
            .strip_prefix("/api/groups/")
            .is_some_and(wegent_groups::is_legacy_member_delete)
}

const DEFAULT_HOST: &str = "0.0.0.0";
const DEFAULT_PORT: u16 = 8000;
use wegent_backend_config::DEFAULT_PYTHON_UPSTREAM;
const DEFAULT_SHUTDOWN_GRACE: Duration = Duration::from_secs(10);
// The locked OriginService uses hyper-util's 90s idle connection pool. Keep
// loopback connections alive beyond that lease; the independent public gateway
// retains its default 15s request-head deadline.
const ORIGIN_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(120);

fn origin_runtime_config(shutdown_grace: Duration) -> brz_http_server::hyper::Config {
    brz_http_server::hyper::Config {
        header_read_timeout: ORIGIN_HEADER_READ_TIMEOUT,
        shutdown_grace,
        ..Default::default()
    }
}

/// Process configuration shared by public and private hybrid Backend binaries.
#[derive(Clone, Debug)]
pub struct HybridConfig {
    pub listen_address: SocketAddr,
    pub python_upstream: Uri,
    pub routes: RouteTable,
    pub python_fallback: bool,
    pub shutdown_grace: Duration,
}

impl HybridConfig {
    /// Loads the listener and upstream settings.
    pub fn from_env() -> Result<Self, BoxError> {
        let host: IpAddr = env::var("WEGENT_RS_LISTEN_HOST")
            .unwrap_or_else(|_| DEFAULT_HOST.to_owned())
            .parse()?;
        let port =
            env::var("WEGENT_RS_LISTEN_PORT").map_or(Ok(DEFAULT_PORT), |port| port.parse())?;
        let python_upstream = env::var("WEGENT_PYTHON_UPSTREAM_URL")
            .unwrap_or_else(|_| DEFAULT_PYTHON_UPSTREAM.to_owned())
            .parse()?;
        Ok(Self {
            listen_address: SocketAddr::new(host, port),
            python_upstream,
            routes: RouteTable::empty(),
            python_fallback: env::var("WEGENT_RS_PYTHON_FALLBACK_ENABLED")
                .map_or(Ok(true), |s| s.parse::<bool>())?,
            shutdown_grace: DEFAULT_SHUTDOWN_GRACE,
        })
    }

    /// Constructs a hybrid configuration without process environment access.
    #[must_use]
    pub fn new(listen_address: SocketAddr, python_upstream: Uri, routes: RouteTable) -> Self {
        Self {
            listen_address,
            python_upstream,
            routes,
            python_fallback: true,
            shutdown_grace: DEFAULT_SHUTDOWN_GRACE,
        }
    }

    #[must_use]
    pub fn with_shutdown_grace(mut self, shutdown_grace: Duration) -> Self {
        self.shutdown_grace = shutdown_grace;
        self
    }

    /// Reports whether a request is selected for the Rust API listener.
    #[must_use]
    pub fn selects_rust(&self, method: &Method, path: &str) -> bool {
        !self.python_fallback
            || (self.routes.matches(method, path) && !legacy_group_delete(method, path))
    }

    /// Build the outer gateway after the application has supplied its route table.
    pub fn gateway<S: RustApi>(
        &self,
        api: S,
        fallback: Option<Gateway<OriginService>>,
    ) -> Result<Gateway<impl RustApi + use<S>>, BoxError> {
        let api = group_members::preserve_member_routes(self, api, fallback.as_ref())?;
        let routes = if self.python_fallback {
            self.routes.clone()
        } else {
            RouteTable::all()
        };
        let gateway = Gateway::new(routes, api, &self.python_upstream)?;
        Ok(match fallback {
            Some(fallback) => gateway.with_fallback_gateway(fallback),
            None => gateway,
        })
    }
}

/// Runs a route-selective service with Python as the fallback origin.
///
/// # Errors
///
/// Returns an error when the upstream URL is invalid, the listener cannot bind,
/// or the gateway accept loop fails.
pub async fn serve_hybrid<S, F>(config: HybridConfig, api: S, shutdown: F) -> Result<(), BoxError>
where
    S: RustApi,
    F: Future<Output = ()>,
{
    let gateway = config.gateway(RequestIdFilter::new(SourceCorsFilter::new(api)), None)?;
    serve_gateway(config, gateway, shutdown).await
}

async fn serve_gateway<S: RustApi, F: Future<Output = ()>>(
    config: HybridConfig,
    gateway: Gateway<S>,
    shutdown: F,
) -> Result<(), BoxError> {
    // Apply CORS to the public boundary for both ordinary and caller-supplied
    // gateways, before any cutover or recording admission can run.
    let gateway = gateway.with_cors(gateway_cors())?;
    let listener = bind(config.listen_address).await?;

    info!(
        listen = %listener.local_addr()?,
        python_upstream = %config.python_upstream,
        python_fallback = config.python_fallback,
        "Wegent migration gateway started"
    );

    serve(listener, gateway, shutdown, config.shutdown_grace).await?;
    Ok(())
}

/// Serves a macro-exported application behind the hybrid gateway.
///
/// The Breeze router listens only on an ephemeral loopback address. The public
/// listener sends registered Rust routes to it and forwards every other route
/// directly to Python.
///
/// # Errors
///
/// Returns an error when either listener cannot bind or serve, or when an
/// internal origin URL cannot be constructed.
pub async fn serve_hybrid_application<F>(
    config: HybridConfig,
    application: Application,
    shutdown: F,
) -> Result<(), BoxError>
where
    F: Future<Output = ()>,
{
    serve_hybrid_application_with_gateway(config, application, shutdown, |config, api| {
        config.gateway(api, None)
    })
    .await
}

// A cancelled future cannot await Server::close. Unregister any namespaces
// left after a failed bind or cancellation, breaking the path from the local
// emitters back to the runtime and its queue senders.
struct SocketNamespaces<'a> {
    server: &'a brz_socket_io::Server,
    runtime: tokio::runtime::Handle,
}

impl Drop for SocketNamespaces<'_> {
    fn drop(&mut self) {
        // Disconnect hooks spawn tasks even when an embedding application
        // drops the gateway future outside the runtime that polled it.
        let _entered = self.runtime.enter();
        let io = self.server.io();
        for namespace in io.nsps() {
            io.delete_ns(namespace.ns_path());
        }
    }
}

/// Serves an application using a caller-supplied gateway assembly.
///
/// The caller controls dispatch while sharing application authentication,
/// the loopback API listener and graceful shutdown with the default runtime.
///
/// # Errors
/// Returns gateway construction, listener binding and serving errors.
pub async fn serve_hybrid_application_with_gateway<S, F, G>(
    config: HybridConfig,
    application: Application,
    shutdown: F,
    build_gateway: G,
) -> Result<(), BoxError>
where
    S: RustApi,
    F: Future<Output = ()>,
    G: FnOnce(
        &HybridConfig,
        RequestIdFilter<SourceCorsFilter<OriginService>>,
    ) -> Result<Gateway<S>, BoxError>,
{
    let Application {
        state,
        routes,
        background_jobs,
    } = application;
    let job_client = state.background_jobs.clone();
    let job_grace = job_client.configuration().shutdown_grace;
    let authenticator = crate::auth::AppAuthenticator::new(state.authentication_services());
    let worker_shutdown = Arc::clone(&state.shutdown);
    let _workers = worker_shutdown.gateway_workers();
    let socketio = crate::socketio::handlers::build(&state).await?;
    let _namespaces = SocketNamespaces {
        server: &socketio,
        runtime: tokio::runtime::Handle::current(),
    };
    let routes = Arc::new(routes);
    let mut config = config;
    config.routes = if config.python_fallback {
        RouteTable::from_router(Arc::clone(&routes), vec![socketio.config().path.clone()])
    } else {
        RouteTable::all()
    };
    // Diagnostic archives can exceed the general 100 MiB cap. Share the
    // assembled router and auth policy, but isolate the feedback body budget.
    let mut feedback_config = server_config();
    let max = crate::cloud_projects::issue_creation::bundle_limit()
        .saturating_add(1024 * 1024)
        .min(u32::MAX as usize);
    feedback_config.max_request_body_bytes = feedback_config.max_request_body_bytes.max(max);
    feedback_config.max_in_flight_request_body_bytes =
        feedback_config.max_in_flight_request_body_bytes.max(max);
    let feedback = brz_http_server::hyper::HandlerService::with_authenticator(
        crate::http_fallback::FastApiFallback::new(routes.clone()).with_filter(FastApiCorsFilter),
        crate::auth::AppAuthenticator::new(state.authentication_services()),
        feedback_config,
    )?;
    let http = brz_http_server::hyper::HandlerService::with_authenticator(
        crate::http_fallback::FastApiFallback::new(routes).with_filter(FastApiCorsFilter),
        authenticator,
        server_config(),
    )?;
    // Route small forms and receipt checks through normal admission, even
    // while a large upload occupies the entire diagnostics budget.
    let http = hyper::service::service_fn(move |request: http::Request<hyper::body::Incoming>| {
        use hyper::{body::Body, service::Service};
        if request.uri().path() == "/api/v1/feedback"
            && request
                .body()
                .size_hint()
                .upper()
                .is_none_or(|n| n > 1024 * 1024)
            && !request.uri().query().is_some_and(|q| {
                url::form_urlencoded::parse(q.as_bytes())
                    .any(|(key, value)| key == "preview" && value == "true")
            })
        {
            feedback.call(request)
        } else {
            http.call(request)
        }
    });
    let api_service = brz_http_server::hyper::Mount::new(
        socketio.config().path.clone(),
        // Engine.IO owns this mount's CORS policy: its HTTP responses reflect
        // the Origin without the FastAPI boundary's expose/Vary headers, and a
        // successful protocol switch keeps only the handshake headers.
        crate::socketio::upgrade::CorsOptOut::new(socketio.service()),
        http,
    )?;
    let api_listener =
        tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).await?;
    let api_address = api_listener.local_addr()?;
    let api_origin: Uri = format!("http://{api_address}").parse()?;
    let api = OriginService::new(&api_origin)?.with_response_cors();
    let (stop_servers, mut api_stopped) = tokio::sync::watch::channel(false);

    info!(listen = %api_address, "Wegent exported Rust APIs started");

    let api_server = brz_http_server::hyper::serve(
        api_listener,
        move |_| api_service.clone(),
        async {
            let _ = api_stopped.wait_for(|stopped| *stopped).await;
            if let Err(error) = socketio.close().await {
                tracing::error!(%error, "Socket.IO namespace shutdown failed");
            }
        },
        origin_runtime_config(config.shutdown_grace),
    );
    #[cfg(unix)]
    let api_server = {
        let ipc = crate::ipc::bind(&state, stop_servers.subscribe(), config.shutdown_grace)?;
        async move {
            tokio::try_join!(api_server, ipc)?;
            Ok::<_, std::io::Error>(())
        }
    };
    let gateway = build_gateway(&config, RequestIdFilter::new(SourceCorsFilter::new(api)))?
        .with_cors(gateway_cors())?;
    // Bind both listeners before any opted-in background work can cause side effects.
    let listener = bind(config.listen_address).await?;
    info!(
        listen = %listener.local_addr()?,
        python_upstream = %config.python_upstream,
        python_fallback = config.python_fallback,
        "Wegent migration gateway started"
    );
    let ack_probe = if let (Some(rpc), Some(redis)) = (
        state.socketio_rpc.as_ref(),
        state.socketio_redis.as_ref().or(state.redis.as_ref()),
    ) {
        rpc.prepare_ack_probe(redis).await?
    } else {
        None
    };
    let mut jobs =
        crate::background_jobs::BackgroundJobsRuntime::start(background_jobs, &job_client).await?;
    match wegent_channel_streaming::messager_config::enabled_non_dingtalk_count(&state.mysql).await
    {
        Ok(count) => info!(count, "Discovered enabled non-DingTalk channels"),
        Err(error) => tracing::warn!(%error, "Failed to discover IM channels"),
    }

    // Follow the lifespan order. Waiting for terminal invalidations must not
    // block the initial job scans, but must finish before serving requests.
    if let Some(redis) = state.redis.as_ref() {
        wegent_terminal::start_invalidation_listener(redis.clone()).await;
    }
    if let Some(probe) = ack_probe {
        tokio::spawn(probe);
    }
    let stop_jobs = jobs.stop_sender();
    let gateway_stop = stop_servers.clone();
    let mut gateway_stopped = stop_servers.subscribe();
    let external_stop_jobs = stop_jobs.clone();
    let shutdown_state = worker_shutdown.as_ref();
    let shutdown_redis = state.redis.clone();
    let plugin_writes = state.plugin_write_tracker.clone();
    // All serving and shutdown tasks now own the handles they use.
    drop(state);
    let shutdown = async move {
        // Drop the watch read guard before waiting for the request drain.
        let drain = tokio::select! {
            () = shutdown => true,
            _ = gateway_stopped.wait_for(|stopped| *stopped) => false,
        };
        if drain {
            shutdown_state
                .drain(
                    shutdown_redis.as_ref(),
                    crate::shutdown_state::graceful_timeout(),
                    true,
                )
                .await;
        }
        let _ = gateway_stop.send(true);
        let _ = external_stop_jobs.send(true);
    };
    let gateway = serve(listener, gateway, shutdown, config.shutdown_grace);
    tokio::pin!(api_server);
    tokio::pin!(gateway);

    let result: Result<(), BoxError> = async {
        tokio::select! {
            gateway_result = &mut gateway => {
                let _ = stop_servers.send(true);
                let _ = stop_jobs.send(true);
                let api_result = api_server.await;
                gateway_result?;
                api_result?;
                Ok(())
            }
            api_result = &mut api_server => {
                let _ = stop_servers.send(true);
                let _ = stop_jobs.send(true);
                let _ = gateway.await;
                api_result?;
                Err(std::io::Error::other("exported Rust API listener stopped unexpectedly").into())
            }
            error = jobs.failed() => {
                let _ = stop_servers.send(true);
                let _ = stop_jobs.send(true);
                let _ = tokio::join!(&mut api_server, &mut gateway);
                Err(error.into())
            }
        }
    }
    .await;
    let shutdown_result = jobs.shutdown(job_grace).await;
    let socketio_result = socketio.close().await;
    if !Box::pin(plugin_writes.close_and_drain(config.shutdown_grace)).await {
        tracing::warn!("timed out waiting for in-flight plugin writes to release leases");
    }
    socketio_result?;
    result?;
    shutdown_result?;
    Ok(())
}

/// Runs the hybrid Backend until the process receives an interrupt or terminate
/// signal.
///
/// # Errors
///
/// Returns the same listener, upstream configuration, and serving errors as
/// [`serve_hybrid_application`].
pub async fn run_hybrid(config: HybridConfig, application: Application) -> Result<(), BoxError> {
    run_hybrid_with_fallback(config, application, None).await
}

/// Run the standard gateway with an optional, preconfigured fallback origin.
/// Keep the listener and shutdown futures in this crate when only the fallback differs.
pub fn run_hybrid_with_fallback(
    config: HybridConfig,
    application: Application,
    fallback: Option<Gateway<OriginService>>,
) -> futures_util::future::BoxFuture<'static, Result<(), BoxError>> {
    Box::pin(serve_hybrid_application_with_gateway(
        config,
        application,
        shutdown_signal(),
        move |config, api| config.gateway(api, fallback),
    ))
}

/// Runs a caller-supplied gateway until an interrupt or terminate signal.
///
/// # Errors
/// Returns the errors from [`serve_hybrid_application_with_gateway`].
pub async fn run_hybrid_with_gateway<S, G>(
    config: HybridConfig,
    application: Application,
    build_gateway: G,
) -> Result<(), BoxError>
where
    S: RustApi,
    G: FnOnce(
        &HybridConfig,
        RequestIdFilter<SourceCorsFilter<OriginService>>,
    ) -> Result<Gateway<S>, BoxError>,
{
    Box::pin(serve_hybrid_application_with_gateway(
        config,
        application,
        shutdown_signal(),
        build_gateway,
    ))
    .await
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};

        let mut terminate = signal(SignalKind::terminate()).expect("install SIGTERM handler");
        tokio::select! {
            result = tokio::signal::ctrl_c() => {
                result.expect("install Ctrl+C handler");
            }
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c()
        .await
        .expect("install Ctrl+C handler");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires disposable loopback Redis and an isolated IPC socket"]
    async fn failed_gateway_bind_releases_socket_dependencies() -> Result<(), BoxError> {
        let address: SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
        assert!(address.ip().is_loopback());
        let redis = crate::config::RedisConfig::from_urls(&format!("redis://{address}/0"), None)?;
        let rpc = crate::socketio_rpc::SocketIoRpc::start_subscriber(&redis, None);
        let rpc_ref = Arc::downgrade(&rpc);
        let mut state = crate::app_test_support::app(brz_mysql::MysqlService::connect_lazy(
            "mysql://root@127.0.0.1:1/test",
        )?);
        Arc::get_mut(&mut state).unwrap().socketio_rpc = Some(rpc);
        let dispatch = Arc::downgrade(state.dispatch_resources());
        let occupied = std::net::TcpListener::bind("127.0.0.1:0")?;
        let config = HybridConfig::new(
            occupied.local_addr()?,
            "http://127.0.0.1:8004".parse()?,
            RouteTable::empty(),
        );
        let app = Application {
            state,
            routes: Default::default(),
            background_jobs: Default::default(),
        };
        let error = serve_hybrid_application(config, app, std::future::pending())
            .await
            .unwrap_err();
        assert_eq!(
            error
                .downcast_ref::<std::io::Error>()
                .map(std::io::Error::kind),
            Some(std::io::ErrorKind::AddrInUse),
            "{error}"
        );
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while dispatch.strong_count() > 0 || rpc_ref.strong_count() > 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("failed bind retained dispatch or Socket.IO RPC resources");
        Ok(())
    }

    #[test]
    fn explicit_config_preserves_empty_route_fallback() {
        let routes = RouteTable::empty();
        let config = HybridConfig::new(
            "127.0.0.1:0".parse().unwrap(),
            "http://127.0.0.1:8004".parse().unwrap(),
            routes,
        );

        assert!(config.routes.is_empty());
        assert!(!config.selects_rust(&Method::GET, "/unknown"));
        let mut isolated = config.clone();
        isolated.python_fallback = false;
        assert!(isolated.selects_rust(&Method::GET, "/unknown"));
        assert_eq!(config.listen_address.port(), 0);
        assert_eq!(config.shutdown_grace, DEFAULT_SHUTDOWN_GRACE);
    }
}
