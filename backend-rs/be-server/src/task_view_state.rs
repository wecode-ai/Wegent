// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Wire task projections to the deployment's store and extensions.

use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

use wegent_task_views::TaskViewsState;

use crate::AppState;
use wegent_backend_config::{DEFAULT_PYTHON_UPSTREAM, env_or_dotenv};
use wegent_task_mutations::ProjectDeletionEffects;

impl ProjectDeletionEffects for AppState {
    fn standalone(&self) -> bool {
        can_stop_embedded_chat(
            env_or_dotenv("STANDALONE_MODE").as_deref(),
            &wegent_responses_streaming::routing::chat_shell_mode(),
        )
    }

    fn stop_local_chat(
        &self,
        task_id: i64,
        timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<bool, ()>> + Send + '_>> {
        Box::pin(async move {
            if timeout.is_zero() {
                return Err(());
            }
            let token = self
                .internal_chat
                .internal_service_token
                .as_deref()
                .ok_or(())?;
            let upstream = env_or_dotenv("WEGENT_PYTHON_UPSTREAM_URL")
                .unwrap_or_else(|| DEFAULT_PYTHON_UPSTREAM.into());
            let api = env_or_dotenv("API_PREFIX").unwrap_or_else(|| "/api".into());
            let endpoint = format!(
                "{}{}/internal/services/tasks/{task_id}/stop-local-chat",
                upstream.trim_end_matches('/'),
                api.trim_end_matches('/')
            );
            let response = self
                .attachment_http
                .post(endpoint.as_str())
                .map_err(|_| ())?
                .bearer_auth(token.trim())
                .timeout(timeout + Duration::from_millis(250))
                .json(&serde_json::json!({"timeout": timeout.as_secs_f64()}))
                .send()
                .await
                .map_err(|_| ())?;
            match response.status().as_u16() {
                204 => Ok(true),
                409 => Ok(false),
                _ => Err(()),
            }
        })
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

fn can_stop_embedded_chat(standalone: Option<&str>, chat_shell_mode: &str) -> bool {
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
    use super::can_stop_embedded_chat;

    #[test]
    fn embedded_stop_is_used_only_for_standalone_package_mode() {
        assert!(can_stop_embedded_chat(Some(" TRUE "), "package"));
        assert!(!can_stop_embedded_chat(Some("true"), "http"));
        assert!(!can_stop_embedded_chat(Some("false"), "package"));
        assert!(!can_stop_embedded_chat(None, "package"));
    }
}
