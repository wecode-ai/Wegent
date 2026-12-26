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
        can_stop_embedded_chat(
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
        publish_invitation: invitation_publisher(app),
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

fn invitation_publisher(app: &AppState) -> wegent_task_views::InvitePublisher {
    use crate::socketio::runtime::{CHAT_NAMESPACE, deliver_local_emit};
    use wegent_device_lifecycle::device_lifecycle::publish_room_event;
    let redis = app.socketio_redis.clone().or_else(|| app.redis.clone());
    Arc::new(move |recipient, payload| {
        let redis = redis.clone();
        Box::pin(async move {
            const EVENT: &str = "task:invited";
            for room in [
                format!("user:{recipient}"),
                format!("wework:user:{recipient}"),
            ] {
                deliver_local_emit(CHAT_NAMESPACE, EVENT, &room, None, &payload).await;
                publish_room_event(redis.as_ref(), EVENT, &payload, CHAT_NAMESPACE, &room).await;
            }
        })
    })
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
