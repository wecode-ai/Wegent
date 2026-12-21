// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Cloud project permissions, board reads, and shared LoopNode persistence.
#![forbid(unsafe_code)]

use brz_mysql::MysqlService;
use std::sync::Arc;
use wegent_backend_config as config;
use wegent_backend_persistence::sql_support;
#[cfg(test)]
use wegent_backend_test_support::{self as json_contract_tests, self as sql_test_support};
use wegent_http_compat as http_compat;
use wegent_identity::{
    auth,
    user_reader::{self, UserByIdReader},
};
use wegent_python_compat::json_compat;

pub mod agent_authorization;
pub mod board_snapshot;
pub mod cloud_projects;
pub mod delivery_storage;
pub mod loop_item_attachments;
pub mod loop_item_executions;
pub mod loop_item_pages;
mod loop_items;
pub mod loop_node_storage;
pub mod loop_tasks;
pub mod project_authority;
pub mod project_change_requests;
pub mod project_chat_message;
pub mod project_device_access;
pub mod project_execution;
pub mod project_group_access;
pub mod project_issues;
pub mod project_profile;
pub mod project_routing_diagnostics;
pub mod project_runner_recovery;
pub mod project_store;

mod cloud_files;
mod cloud_project_automations;
pub use cloud_project_automations::{feedback_handoff, schedule as automation_schedule};
mod cloud_projects_members;
mod cloud_projects_runtime_default;
mod loop_deliveries;

/// Report online status in the same order as the requested owner/route pairs.
#[async_trait::async_trait]
pub trait DevicePresence: Send + Sync {
    async fn online_statuses(&self, devices: &[(i32, String)]) -> Vec<Option<String>>;
}

/// The resolved role used when projecting editability of group-owned Teams.
#[async_trait::async_trait]
pub trait TeamGroupRoles: Send + Sync {
    async fn effective_roles(
        &self,
        user_id: i64,
        namespaces: &[String],
    ) -> brz_mysql::MysqlResult<Vec<(String, String)>>;
    async fn effective_role(
        &self,
        user_id: i64,
        namespace: &str,
    ) -> brz_mysql::MysqlResult<Option<String>>;
}

/// Why a persisted cloud model reference did not authorize.
#[derive(Debug, Clone)]
pub enum CloudModelDenial {
    /// The Source `require_cloud_model` routing error: the reference is
    /// unavailable or no longer authorized for this user.
    Denied,
    /// A dependency failure the endpoint reports as an unhandled 500.
    Internal(String),
}

/// `runner_cloud_models.require_cloud_model`: authorize one cloud model
/// reference persisted in an execution route.
///
/// The model catalog, the public-model whitelist, and the LLM proxy protocol
/// live in the model and proxy services owned by `be-server`, so the queue
/// annotation reaches them through this interface instead of duplicating them.
#[async_trait::async_trait]
pub trait RunnerCloudModels: Send + Sync {
    /// Offer only visible runners and non-secret model fields when a saved
    /// automation needs an explicit policy or model.
    async fn selection_options(
        &self,
        mysql: &loop_item_executions::TransactionView<'_>,
        user: &wegent_identity::auth::UserRow,
        devices: &[i64],
        authorized: &std::collections::HashSet<i64>,
    ) -> Result<(Vec<serde_json::Value>, Vec<serde_json::Value>), http_compat::FastApiError>;

    async fn require_cloud_model(
        &self,
        user_id: i32,
        model: &serde_json::Value,
        viewer: Option<&wegent_identity::auth::UserRow>,
        project_model_id: Option<i64>,
    ) -> Result<(), CloudModelDenial>;

    /// Check a newly submitted automation against the caller's transaction.
    async fn require_cloud_model_on(
        &self,
        tx: &mut brz_mysql::MysqlTransactionService,
        viewer: &wegent_identity::auth::UserRow,
        model: &serde_json::Value,
        allow_hidden: bool,
    ) -> Result<(), CloudModelDenial>;
}

pub struct ProjectState {
    pub workbench_events: Arc<dyn cloud_projects::WorkbenchPublisher>,
    pub execution_cancellations: Arc<dyn loop_item_executions::ExecutionCancellations>,
    pub mysql: MysqlService,
    /// The shared Redis service, used for the `kind:v2` capability cache.
    pub redis: Option<brz_redis::RedisService>,
    pub device_presence: Arc<dyn DevicePresence>,
    pub attachment_http: brz_http::Client,
    pub issue_page_cache: loop_item_pages::IssuePageCache,
    pub jwt_key: String,
    pub user_reader: Arc<dyn UserByIdReader>,
    pub team_group_roles: Arc<dyn TeamGroupRoles>,
    pub cloud_models: Arc<dyn RunnerCloudModels>,
}

impl ProjectState {
    fn loop_item_reads(&self) -> LoopItemReads<'_> {
        LoopItemReads {
            mysql: &self.mysql,
            user_reader: self.user_reader.as_ref(),
        }
    }

    fn external_issue_reads<'a>(
        &'a self,
        http: &'a brz_http::RequestHttp<'a>,
    ) -> ExternalIssueReads<'a> {
        ExternalIssueReads {
            mysql: &self.mysql,
            attachment_http: http,
            jwt_key: &self.jwt_key,
        }
    }
}

pub struct LoopItemReads<'a, M = MysqlService> {
    pub mysql: &'a M,
    pub user_reader: &'a dyn UserByIdReader,
}

pub struct ExternalIssueReads<'a> {
    pub mysql: &'a MysqlService,
    pub attachment_http: &'a brz_http::RequestHttp<'a>,
    pub jwt_key: &'a str,
}

brz_http_server::registry!(
    group = project_coordination,
    dependencies(state: Arc<ProjectState>, mysql: MysqlService, attachment_http: brz_http::Client),
    auth = auth::AppAuthenticator
);

pub fn routes(
    state: Arc<ProjectState>,
) -> Result<brz_http_server::Router<auth::AppAuthenticator>, brz_http_server::RegistryError> {
    let mysql = state.mysql.clone();
    let attachment_http = state.attachment_http.clone();
    brz_http_server::handlers!(state, mysql, attachment_http; group = project_coordination)
}

/// Registered paths and method bits used by the gateway ownership tests.
pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_project_coordination::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}

/// FastAPI boolean query parsing (pydantic v2 accepted literals).
pub(crate) fn query_bool(name: &str, value: &str) -> Result<bool, http_compat::FastApiError> {
    match value.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" | "y" | "t" => Ok(true),
        "false" | "0" | "no" | "off" | "n" | "f" => Ok(false),
        _ => Err(http_compat::FastApiError::request_validation(
            serde_json::json!([{
                "type": "bool_parsing",
                "loc": ["query", name],
                "msg": "Input should be a valid boolean, unable to interpret input",
                "input": value,
            }]),
        )),
    }
}
