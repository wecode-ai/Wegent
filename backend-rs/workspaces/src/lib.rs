// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Collaborative workspaces, members, and execution environments.

#![forbid(unsafe_code)]

use std::sync::Arc;
use wegent_http_compat as http_compat;
use wegent_identity::auth::{self, AppAuthenticator};
use wegent_identity::user_reader;

mod runner_catalog;
pub use runner_catalog::{personal_selection_environments, selection_environments};
mod workspace_detail;
mod workspace_members;
mod workspace_rendering;
mod workspaces;
mod workspaces_execution_environments;

/// Read device presence in the same order as the requested owner/route pairs.
#[async_trait::async_trait]
pub trait DevicePresence: Send + Sync {
    async fn online_info(&self, devices: &[(i32, String)]) -> Vec<Option<serde_json::Value>>;
}

/// Project-scoped execution-environment visibility for
/// `GET /api/v1/resources/execution-environments?project_id=...`.
///
/// The source runs `require_cloud_project_role(Viewer)` and
/// `project_environment_ids` on the request's database session, so the
/// implementation receives that pinned transaction.
#[async_trait::async_trait]
pub trait ProjectEnvironments: Send + Sync {
    /// `require_cloud_project_role(db, project_id, user_id)` followed by
    /// `project_environment_ids(db, project_id)`; `Ok(None)` is the source
    /// `404 "Cloud project not found"`.
    async fn readable_project_environment_ids(
        &self,
        transaction: &mut brz_mysql::MysqlTransactionService,
        user_id: i32,
        project_id: &str,
    ) -> Result<Option<std::collections::HashSet<i64>>, brz_mysql::MysqlError>;
}

pub struct WorkspaceState {
    pub mysql: brz_mysql::MysqlService,
    pub device_presence: Arc<dyn DevicePresence>,
    pub project_environments: Arc<dyn ProjectEnvironments>,
}

brz_http_server::registry!(
    dependencies(state: Arc<WorkspaceState>),
    auth = AppAuthenticator
);

pub fn routes(
    state: Arc<WorkspaceState>,
) -> Result<brz_http_server::Router<AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(state = state)
}

/// Registered paths and HTTP methods for gateway ownership verification.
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
