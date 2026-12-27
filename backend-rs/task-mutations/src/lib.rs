// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Task and subtask mutation routes on the shared task store.

#![forbid(unsafe_code)]

use std::{future::Future, pin::Pin, sync::Arc};

use wegent_executor_manager::executor_manager::ExecutorManager;
use wegent_identity::{auth::AppAuthenticator, user_reader::UserByIdReader};
use wegent_task_views::TaskViewsState;

mod subtask_edit;
mod task_mutation_api;

pub use task_mutation_api::delete_task::delete_task;
pub use task_mutation_api::placeholder::reserve_placeholder;
pub use task_mutation_api::{CancelledTaskPublisher, TaskUpdateBody, cancel_task, update_task};

/// Render the Task document for stores using the same CRD as task mutations.
pub fn dump_task_crd(document: &serde_json::Value) -> String {
    task_mutation_api::task_crd::dump(document)
}

/// Whether a device cancellation has exceeded the configured recovery timeout.
pub fn device_cancellation_is_stale(
    updated: &serde_json::Value,
    now: chrono::DateTime<chrono::Local>,
) -> bool {
    let Some(raw) = updated.as_str() else {
        return false;
    };
    let age = if let Ok(time) = chrono::DateTime::parse_from_rfc3339(raw) {
        now.signed_duration_since(time)
    } else if let Ok(time) = raw.parse::<chrono::NaiveDateTime>() {
        now.naive_local() - time
    } else {
        return false;
    };
    let timeout = std::env::var("CANCELLING_STUCK_TIMEOUT_SECONDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1800);
    age > chrono::Duration::seconds(timeout)
}

pub trait ProjectDeletionEffects: Send + Sync {
    fn standalone(&self) -> bool;

    fn enqueue_memory_cleanup(
        &self,
        owner: i64,
        task_id: i64,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

pub struct TaskMutationsState {
    pub project_deletion_effects: std::sync::Weak<dyn ProjectDeletionEffects>,
    pub socketio_rpc: Option<Arc<wegent_socket_events::socketio_rpc::SocketIoRpc>>,
    pub cancelled_tasks: std::sync::Weak<dyn CancelledTaskPublisher>,
    pub views: Arc<TaskViewsState>,
    pub executor_manager: ExecutorManager,
    pub user_reader: Arc<dyn UserByIdReader>,
}

brz_http_server::registry!(
    dependencies(state: Arc<TaskMutationsState>),
    auth = AppAuthenticator
);

pub fn routes(
    state: Arc<TaskMutationsState>,
) -> Result<brz_http_server::Router<AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(state = state)
}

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
