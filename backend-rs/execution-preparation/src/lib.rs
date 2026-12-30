// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Resolve shared agent and model inputs before dispatch.

#![forbid(unsafe_code)]

use wegent_access::permissions;
use wegent_backend_config as config;
use wegent_backend_persistence::request_sql;
#[cfg(test)]
use wegent_backend_test_support as sql_test_support;
use wegent_capabilities::task_skills;
use wegent_directory::erp_provider;
use wegent_http_compat as http_compat;
use wegent_http_compat::FastApiError;
use wegent_identity::user_reader;
use wegent_mcp_providers::{mcp_provider_registry, mcp_user_service, user_mcp_oauth};
use wegent_python_compat::json_compat;

pub mod bot_config;
pub mod codex_catalog;
pub mod codex_upstream;
pub mod ghost;
pub mod kind_reload;
pub mod mcp_servers;
pub mod model;
pub mod model_config;
pub mod model_selection;
pub mod provider_guidance;
pub mod reasoning;
pub mod resolution;
pub mod shell;
pub mod skills;
pub mod subscription;
pub mod subtask_bot;

pub fn dependency(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "responses create dependency failure");
    FastApiError::internal()
}

pub fn request_dependency(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(
        reason = mysql_failure_kind(&error),
        mysql_code = error.database_code(),
        "build_execution_request dependency failure"
    );
    FastApiError::internal()
}

/// Classify a dependency failure without logging server messages or query data.
pub fn mysql_failure_kind(error: &brz_mysql::MysqlError) -> &'static str {
    use brz_mysql::MysqlError;
    match error {
        MysqlError::PoolTimedOut => "mysql_pool_timeout",
        MysqlError::QueryTimedOut => "mysql_query_timeout",
        MysqlError::Decode { .. } | MysqlError::UnexpectedNull { .. } => "mysql_decode",
        MysqlError::Database { .. } | MysqlError::TransactionRollback { .. } => "mysql_database",
        _ => "mysql_client",
    }
}
