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
pub use runner_catalog::{
    DeviceKindRow as RunnerDevice, personal_selection_environments,
    picker_entries as runner_picker_entries, selection_environments,
};
mod workspace_agent_remove;
mod workspace_agents;
pub use workspace_agents::require_viewer as require_workspace_viewer;
mod workspace_agent_add;
mod workspace_detail;
mod workspace_member_add;
mod workspace_members;
mod workspace_rendering;
mod workspace_request_body;
mod workspaces;
mod workspaces_execution_environments;

/// Read device presence in the same order as the requested owner/route pairs.
#[async_trait::async_trait]
pub trait DevicePresence: Send + Sync {
    async fn prepare_environment(
        &self,
        owner: i64,
        logical: &str,
        route: &str,
        environment: &str,
        request: serde_json::Value,
    ) -> Result<serde_json::Value, http_compat::FastApiError>;
    async fn disconnect_runner(&self, owner: i32, device: &str) -> Result<(), String>;
    async fn refresh_catalog(&self, owner: i32, route: &str) -> Result<serde_json::Value, String>;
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

/// Team permission checks the Workspace Agent authorization endpoint cannot
/// perform inside this crate: `team_share_service.get_resource`'s Reporter
/// check, `_ensure_can_manage_members`'s Maintainer check, and
/// `can_edit_team`'s non-default group branch. The source runs them on the
/// request session; implementations live where the Kind cache, ERP directory
/// and entity resolvers are assembled.
#[async_trait::async_trait]
pub trait TeamAccess: Send + Sync {
    /// `TeamShareService.check_permission(..., Reporter)`: the direct member
    /// row, then the entity bindings, then the group role.
    async fn can_read_team(&self, team_id: i64, user_id: i64) -> Result<bool, String>;

    /// `TeamShareService.check_permission(..., Maintainer)`.
    async fn can_manage_team(&self, team_id: i64, user_id: i64) -> Result<bool, String>;

    /// `can_edit_team`'s non-default namespace branch
    /// (`check_group_permission(..., Developer)`).
    async fn can_edit_team(&self, user_id: i64, namespace: &str) -> Result<bool, String>;
}

pub struct WorkspaceState {
    pub project: Arc<wegent_project_coordination::ProjectState>,
    pub readiness: Arc<wegent_resource_readiness::ResourceReadinessState>,
    pub mysql: brz_mysql::MysqlService,
    pub device_presence: Arc<dyn DevicePresence>,
    pub project_environments: Arc<dyn ProjectEnvironments>,
    pub team_access: Arc<dyn TeamAccess>,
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
