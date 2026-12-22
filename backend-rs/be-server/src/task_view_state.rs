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
        env_or_dotenv("STANDALONE_MODE").is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "true" | "1" | "yes" | "on" | "t" | "y"
            )
        })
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
                .header("Authorization", format!("Bearer {token}"))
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

    fn cleanup_memories(&self, owner: i64, task_id: i64) {
        if wegent_execution_request::memory_context::enabled() {
            self.responses_dispatch
                .submit(crate::responses::dispatch::DispatchJob::MemoryCleanup { owner, task_id });
        }
    }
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
