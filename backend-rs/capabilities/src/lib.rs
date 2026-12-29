//! Skill catalogue authorization, task skill resolution, and cached Kind reads.

#![forbid(unsafe_code)]

use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_access::permissions;
use wegent_backend_config as config;
use wegent_backend_persistence::{request_sql, sql_support};
#[cfg(test)]
use wegent_backend_test_support as sql_test_support;
#[cfg(test)]
use wegent_backend_test_support as json_contract_tests;
use wegent_directory::erp_provider;
use wegent_directory::erp_provider::ErpProvider;
use wegent_http_compat as http_compat;
use wegent_identity::{auth, headers, jwt_compat};
use wegent_python_compat::json_compat;
use wegent_resource_store::{crd, resource_refs};
use wegent_task_store::task_store;
use wegent_task_store::task_store::TaskStore;

pub mod kind_store;
pub mod read_error;
pub mod shell_lookup;
pub mod skill_access;
pub mod skills_unified;
pub mod task_skills;
pub mod user_cache;

brz_http_server::registry!(
    dependencies(
        mysql: MysqlService,
        redis: Option<RedisService>,
        task_store: Arc<dyn TaskStore>,
        erp: Arc<dyn ErpProvider + Send + Sync>,
        entity_resolvers: wegent_access::permissions::EntityResolvers,
    ),
    auth = auth::AppAuthenticator
);

/// Register capability routes with the deployment's retained services.
pub fn routes(
    mysql: MysqlService,
    redis: Option<RedisService>,
    task_store: Arc<dyn TaskStore>,
    erp: Arc<dyn ErpProvider + Send + Sync>,
    entity_resolvers: wegent_access::permissions::EntityResolvers,
) -> Result<brz_http_server::Router<auth::AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(mysql, redis, task_store, erp, entity_resolvers)
}

/// Registered paths and HTTP method bits used to verify the active gateway route table.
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
