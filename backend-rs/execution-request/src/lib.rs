// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Compile execution payloads from authorized task and workspace inputs.

#![forbid(unsafe_code)]

use std::sync::Arc;

use wegent_access::permissions::EntityResolvers;
use wegent_backend_config::{AuthConfig, InternalChatConfig};
use wegent_backend_users::user_profile::UserInfoExtension;
use wegent_directory::erp_provider::ErpProvider;
use wegent_git_repositories::repository_tokens::RepositoryTokenResolver;
use wegent_llm_proxy::LlmProxyCredentials;
use wegent_task_store::task_store::TaskStore;

mod background;
mod connectors;
pub mod contexts;
pub mod git_identity;
mod knowledge_resolution;
pub mod memory_context;
mod preflight;
mod project_workspace;
pub mod request;
pub mod runtime_config;
pub mod schema;
mod session_context;
pub use wegent_execution_preparation::shell;
pub mod skill_generation;
pub mod subscription_window;
pub mod tokens;

pub use session_context::normalize_executor_session;

use wegent_execution_preparation::{
    bot_config, ghost, mcp_servers, model_config, reasoning, resolution, skills, subtask_bot,
};
use wegent_protocol::dispatch;

/// Long-lived dependencies shared by execution request compilers.
/// Caller identities are borrowed for a single turn.
pub struct RequestServices {
    pub kind_cache_redis: Option<brz_redis::RedisService>,
    pub mysql: brz_mysql::MysqlService,
    pub redis: Option<brz_redis::RedisService>,
    pub task_store: Arc<dyn TaskStore>,
    pub entity_resolvers: EntityResolvers,
    pub erp: Arc<dyn ErpProvider + Send + Sync>,
    pub llm_proxy_credentials: Arc<dyn LlmProxyCredentials>,
    pub repository_tokens: Arc<dyn RepositoryTokenResolver>,
    pub user_info_extension: Arc<dyn UserInfoExtension>,
    pub internal_chat: InternalChatConfig,
    pub auth: AuthConfig,
}

impl RequestServices {
    pub fn resource_lookup(&self) -> wegent_access::permissions::ResourceLookup<'_> {
        wegent_access::permissions::ResourceLookup {
            mysql: &self.mysql,
            redis: self.redis.as_ref(),
            entity_resolvers: &self.entity_resolvers,
        }
    }
}
