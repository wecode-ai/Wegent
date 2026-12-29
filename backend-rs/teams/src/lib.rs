// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Team and Bot catalogues, access checks, and related user views.
#![forbid(unsafe_code)]

use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_access::permissions::{self, EntityResolvers};
use wegent_backend_config as config;
use wegent_backend_persistence::sql_support;
#[cfg(test)]
use wegent_backend_test_support::{self as json_contract_tests, self as sql_test_support};
#[cfg(test)]
use wegent_directory::erp_provider;
use wegent_directory::erp_provider::ErpProvider;
use wegent_http_compat as http_compat;
#[cfg(test)]
use wegent_identity::jwt_compat;
use wegent_identity::{auth, headers};
use wegent_python_compat::json_compat;
use wegent_resource_store::crd;
use wegent_task_store::task_store::TaskStore;

mod admin_public_bots;
mod admin_public_kinds;
mod admin_public_teams;
mod bots;
mod create;
mod share_members;
mod teams;

pub use bots::conversion::{ExecutionPolicy, ModelPolicy};
pub use teams::quick_launch::preset_attachment_ids;
pub use teams::{
    NamespaceContext, resolve_namespace_context,
    teams_repository::{AccessibleTeamsQuery, TeamRow, accessible_teams},
};
pub use teams::{auth::TeamsUser, auth_error::AuthError};

pub type PolicyCheck<'a> =
    std::pin::Pin<Box<dyn Future<Output = Result<(), http_compat::FastApiError>> + Send + 'a>>;

/// Validate the editor's device and model grants before persisting a Bot policy.
pub trait BotPolicyValidator: Send + Sync {
    fn validate<'a>(
        &'a self,
        user: &'a auth::UserRow,
        spec: &'a mut serde_json::Value,
        runtime: &'a str,
    ) -> PolicyCheck<'a>;
}

pub struct TeamsState {
    pub user_reader: Arc<dyn wegent_identity::user_reader::UserByIdReader>,
    pub bot_policies: Arc<dyn BotPolicyValidator>,
    pub mysql: MysqlService,
    pub redis: Option<RedisService>,
    pub erp: Arc<dyn ErpProvider + Send + Sync>,
    pub entity_resolvers: EntityResolvers,
    pub task_store: Arc<dyn TaskStore>,
    /// Deployment `userView` extension: the private preference fields a
    /// `UserInDB` response renders next to the public ones.
    pub user_profile: Arc<dyn wegent_backend_users::user_profile::UserViewExtension>,
}

brz_http_server::registry!(
    group = teams,
    dependencies(state: Arc<TeamsState>),
    auth = auth::AppAuthenticator
);

pub fn routes(
    state: Arc<TeamsState>,
) -> Result<brz_http_server::Router<auth::AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(state = state; group = teams)
}

/// Registered paths and method bits used by the gateway ownership tests.
pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_teams::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}
