// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Application-owned Redis configuration and process-lifetime services.
use crate::config::RedisConfig;
use brz_redis::{RedisResult, RedisService, RedisServiceOptions};
use std::time::Duration;
use wegent_backend_config::SocketIoRedisConfig;

/// Read only when constructing a resource, never on the request path.
pub(super) fn resource_name() -> String {
    crate::config::optional_env_or_dotenv("REDIS_RESOURCE_NAME")
        .unwrap_or_else(|| "backend".to_owned())
}

pub async fn shared(config: &RedisConfig) -> RedisResult<RedisService> {
    connect(config, resource_name()).await
}

async fn connect(config: &RedisConfig, name: String) -> RedisResult<RedisService> {
    let options = RedisServiceOptions::default().with_timeout(Duration::from_secs(5));
    connect_with_options(config, name, options).await
}

async fn connect_with_options(
    config: &RedisConfig,
    name: String,
    options: RedisServiceOptions,
) -> RedisResult<RedisService> {
    let options = options
        .with_resource_name(name)
        .with_password(config.password.clone());
    let master = config.endpoint();
    let slave = config.slave_endpoint().unwrap_or_else(|| master.clone());
    RedisService::noshard_with_options(master, [slave], options).await
}

/// Celery's producer and result consumer live independently of application Redis.
pub async fn celery_broker(config: &RedisConfig) -> crate::CeleryBroker {
    let name = resource_name();
    let (publisher, subscriber) = tokio::join!(
        connect(config, format!("{name}-celery-publisher")),
        connect(config, format!("{name}-celery")),
    );
    let publisher = publisher
        .map_err(|error| tracing::warn!(%error, "failed to connect the Celery publisher"))
        .ok();
    let subscriber = subscriber
        .map_err(|error| tracing::warn!(%error, "failed to connect the Celery result subscriber"))
        .ok();
    crate::CeleryBroker::new(publisher, subscriber)
}

/// The Socket.IO Redis adapter's own client.
///
/// The source's adapter (`app/core/socketio_redis.py::ObservedRedisManager`)
/// owns its Redis connection, separate from the application client. Keeping
/// adapter publishes off the shared session prevents one flow's dispatch from
/// blocking another flow's plugin-write lease commands.
pub async fn socketio(
    config: &RedisConfig,
    timeouts: SocketIoRedisConfig,
) -> RedisResult<RedisService> {
    let options = RedisServiceOptions::default()
        .with_timeout(timeouts.socket_timeout)
        .with_connect_timeout(timeouts.connect_timeout);
    let name = format!("{}-socketio", resource_name());
    connect_with_options(config, name, options).await
}

/// The cache extension's own client (`get_redis_client()`).
///
/// The source builds a second, independent client from `REDIS_URL` (plus the
/// optional `REDIS_SLAVE_URL` replica pair) for the cache extension,
/// exactly as `app/core/rate_limit.py` keeps slowapi's separate storage client
/// on the same URL. The extension therefore owns its own connections instead of
/// sharing the application client with every other Redis user. An unavailable
/// Redis yields `None`, which leaves the extension's public readers in place
/// (`CachedUserReader.wrap()` returning `None`).
pub async fn cache_client() -> Option<RedisService> {
    let config = match RedisConfig::from_env() {
        Ok(config) => config,
        Err(error) => {
            tracing::warn!(%error, "failed to load the cache Redis configuration");
            return None;
        }
    };
    match shared(&config).await {
        Ok(service) => Some(service),
        Err(error) => {
            tracing::warn!(%error, "failed to connect the cache Redis service; continuing without Redis-backed caches");
            None
        }
    }
}
