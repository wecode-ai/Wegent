// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Internal workspace-archive endpoints.
//!
//! Mirrors `app/api/endpoints/internal/workspace_archives.py` and the
//! `app/services/workspace_archive` package. `POST
//! /api/internal/workspace-archives/{task_id}/archive-sandbox` archives a
//! sandbox's workspace files, and `POST
//! /api/internal/workspace-archives/{task_id}/restore-sandbox` restores them
//! from the task's latest stored archive.
#![forbid(unsafe_code)]

use brz_http::Client;
use std::sync::Arc;
use wegent_backend_config as config;
use wegent_executor_manager::executor_manager::ExecutorManager;
use wegent_http_compat as http_compat;
use wegent_identity::auth::AppAuthenticator;
use wegent_task_store::task_store::TaskStore;

#[cfg(test)]
mod auth_tests;
mod handler;
mod sandbox;
mod save;
mod service;
mod storage;

pub use save::archive;
pub use service::{recovery_archive_available, restore_workspace_for_runtime};

pub struct ArchiveState {
    pub mysql: brz_mysql::MysqlService,
    pub http: Client,
    pub executor_manager: ExecutorManager,
    pub task_store: Arc<dyn TaskStore>,
}

brz_http_server::registry!(
    group = workspace_archive,
    dependencies(
        state: Arc<ArchiveState>,
        storage_http: brz_http::Client,
        executor_archive_http: Client,
    ),
    auth = AppAuthenticator
);

pub fn routes(
    state: Arc<ArchiveState>,
) -> Result<brz_http_server::Router<AppAuthenticator>, brz_http_server::RegistryError> {
    let executor_archive_http = state.executor_manager.archive_http_client().clone();
    let storage_http = state.http.clone();
    brz_http_server::handlers!(state, storage_http, executor_archive_http; group = workspace_archive)
}

/// Registered paths and method bits used by the gateway ownership tests.
pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_workspace_archive::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}
