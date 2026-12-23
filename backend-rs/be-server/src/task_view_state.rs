// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Wire task projections to the deployment's store and extensions.

use std::{future::Future, pin::Pin, sync::Arc};

use wegent_task_views::TaskViewsState;

use crate::AppState;
use wegent_backend_config::env_or_dotenv;
use wegent_task_mutations::ProjectDeletionEffects;

impl ProjectDeletionEffects for AppState {
    fn standalone(&self) -> bool {
        runs_standalone_package_chat(
            env_or_dotenv("STANDALONE_MODE").as_deref(),
            &wegent_responses_streaming::routing::chat_shell_mode(),
        )
    }

    fn enqueue_memory_cleanup(
        &self,
        owner: i64,
        task_id: i64,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(crate::background_jobs::memory_cleanup::enqueue(
            self, owner, task_id,
        ))
    }
}

fn runs_standalone_package_chat(standalone: Option<&str>, chat_shell_mode: &str) -> bool {
    // HTTP Chat Shell owns its workers outside the embedded Python process.
    chat_shell_mode == "package"
        && standalone.is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "true" | "1" | "yes" | "on" | "t" | "y"
            )
        })
}

pub(crate) fn build(app: &AppState) -> TaskViewsState {
    TaskViewsState {
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        entity_resolvers: app.entity_resolvers.clone(),
        erp: app.erp.clone(),
        task_store: Arc::clone(&app.task_store),
        auth: app.auth.clone(),
        attachment_http: app.attachment_http.clone(),
        video_result_urls: Arc::clone(&app.video_result_urls),
        user_profile: Arc::clone(&app.user_profile),
    }
}

/// Bind mutating task routes to the retained store and executor client.
pub(crate) fn mutations(app: &AppState) -> wegent_task_mutations::TaskMutationsState {
    wegent_task_mutations::TaskMutationsState {
        project_deletion_effects: app.completion_app.get().cloned().unwrap_or_default(),
        socketio_rpc: app.socketio_rpc.clone(),
        cancelled_tasks: app.completion_app.get().cloned().unwrap_or_default(),
        views: Arc::new(build(app)),
        executor_manager: app.executor_manager.clone(),
        user_reader: Arc::clone(&app.user_reader),
    }
}

#[cfg(test)]
mod tests {
    use super::runs_standalone_package_chat;

    #[test]
    fn embedded_chat_requires_standalone_package_mode() {
        assert!(runs_standalone_package_chat(Some(" TRUE "), "package"));
        assert!(!runs_standalone_package_chat(Some("true"), "http"));
        assert!(!runs_standalone_package_chat(Some("false"), "package"));
        assert!(!runs_standalone_package_chat(None, "package"));
    }
}
