//! Password login, device authorization and delegated OAuth with shared identity contracts.
#![forbid(unsafe_code)]
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use wegent_backend_config as config;
use wegent_http_compat as http_compat;
use wegent_identity::auth;

mod api_keys;
pub mod auth_login;
mod delegated_oauth;
mod internal_api_keys;
mod oauth_clients;
mod oauth_provider;
pub mod wework_auth;
pub mod wework_auth_refresh;
#[cfg(test)]
use wegent_http_compat::fallback as http_fallback;
use wegent_identity::{jwt_compat, wework_auth_tokens};

brz_http_server::registry!(
    dependencies(
        mysql: MysqlService,
        redis: Option<RedisService>,
        auth_config: config::AuthConfig,
        frontend_url: String,
    ),
    auth = auth::AppAuthenticator
);

/// Register authentication routes with the retained database and session services.
pub fn routes(
    mysql: MysqlService,
    redis: Option<RedisService>,
    auth_config: config::AuthConfig,
    frontend_url: String,
) -> Result<brz_http_server::Router<auth::AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(mysql, redis, auth_config, frontend_url)
}

/// Derive route ownership metadata from this library's actual HTTP registry.
pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_http_apis::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}
