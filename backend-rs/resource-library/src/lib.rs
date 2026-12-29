// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resource discovery, publication, bindings, and skill downloads.

#![forbid(unsafe_code)]

use std::sync::Arc;

use wegent_access::permissions;
use wegent_backend_config as config;
use wegent_http_compat as http_compat;
use wegent_identity::{auth, headers, internal_auth, jwt_compat};
#[cfg(test)]
use wegent_python_compat::py_set_order;
use wegent_resource_store::crd;
use wegent_task_store::task_store;

#[cfg(test)]
use wegent_backend_test_support as sql_test_support;
#[cfg(test)]
use wegent_backend_test_support as json_contract_tests;

mod admin_marketplace_resources;
mod admin_marketplace_tags;
mod admin_public_ghosts;
mod admin_public_models;
mod admin_public_shells;
mod admin_public_writes;
mod admin_templates;
pub mod marketplace_execution;
mod marketplace_tags;
mod resource_library_listings;
mod resource_library_tags;
mod skills;

pub struct ResourceLibraryState {
    pub git_http: brz_http::Client,
    pub user_reader: Arc<dyn wegent_identity::user_reader::UserByIdReader>,
    pub repository_tokens:
        Arc<dyn wegent_git_repositories::repository_tokens::RepositoryTokenResolver>,
    pub mysql: brz_mysql::MysqlService,
    pub redis: Option<brz_redis::RedisService>,
    pub task_store: Arc<dyn task_store::TaskStore>,
    pub erp: Arc<dyn wegent_directory::erp_provider::ErpProvider + Send + Sync>,
    pub entity_resolvers: permissions::EntityResolvers<brz_redis::RedisService>,
}

brz_http_server::registry!(
    dependencies(state: Arc<ResourceLibraryState>),
    auth = auth::AppAuthenticator
);

pub fn routes(
    state: Arc<ResourceLibraryState>,
) -> Result<brz_http_server::Router<auth::AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(state = state)
}

wegent_http_compat::define_registered_routes!(__http_registry_http_apis);
