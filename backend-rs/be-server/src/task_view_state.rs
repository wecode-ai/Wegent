// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Wire task projections to the deployment's store and extensions.

use crate::background_jobs::BackgroundJobsClient;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::{future::Future, pin::Pin, sync::Arc};
use wegent_project_notifications::IssueImRecipientResolver;

use wegent_task_views::TaskViewsState;

use crate::AppState;
use wegent_backend_config::env_or_dotenv;
use wegent_task_mutations::ProjectDeletionEffects;

/// The cancellation publisher and completion subscribers share a single task store.
/// Mutation callbacks hold weak references so queued work cannot retain the publisher.
pub(crate) struct CompletionHooks {
    pub mutations: Arc<wegent_task_mutations::TaskMutationsState>,
    pub background_jobs: BackgroundJobsClient,
    pub responses_dispatch: Arc<crate::responses::dispatch::ResponsesDispatch>,
    pub socketio_redis: Option<RedisService>,
    pub issue_im_recipient: Option<Arc<dyn IssueImRecipientResolver>>,
}

impl CompletionHooks {
    pub(crate) fn completion<'a>(
        &'a self,
        redis: &'a RedisService,
    ) -> crate::internal_callback::completion::Completion<'a, MysqlService, RedisService> {
        let views = &self.mutations.views;
        crate::internal_callback::completion::Completion {
            hooks: Some(self),
            mysql: &views.mysql,
            redis,
            tables: crate::internal_callback::tables(&views.task_store),
            executor_manager: &self.mutations.executor_manager,
        }
    }
}

impl ProjectDeletionEffects for CompletionHooks {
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
            &self.background_jobs,
            &self.responses_dispatch,
            owner,
            task_id,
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
        publish_invitation: invitation_publisher(app.redis.as_ref(), app.socketio_redis.as_ref()),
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

impl AppState {
    pub(crate) fn completion_hooks(&self) -> &Arc<CompletionHooks> {
        self.completion_hooks.get_or_init(|| {
            Arc::new_cyclic(|hooks: &std::sync::Weak<CompletionHooks>| CompletionHooks {
                mutations: Arc::new(wegent_task_mutations::TaskMutationsState {
                    project_deletion_effects: hooks.clone(),
                    cancelled_tasks: hooks.clone(),
                    socketio_rpc: self.socketio_rpc.clone(),
                    views: Arc::new(build(self)),
                    executor_manager: self.executor_manager.clone(),
                    user_reader: self.user_reader.clone(),
                }),
                background_jobs: self.background_jobs.clone(),
                responses_dispatch: self.responses_dispatch.clone(),
                socketio_redis: self.socketio_redis.clone(),
                issue_im_recipient: self.issue_im_recipient.clone(),
            })
        })
    }
}

fn invitation_publisher(
    optional_redis: Option<&RedisService>,
    socketio_redis: Option<&RedisService>,
) -> wegent_task_views::InvitePublisher {
    use crate::socketio::runtime::{CHAT_NAMESPACE, deliver_local_emit};
    use wegent_device_lifecycle::device_lifecycle::publish_room_event;
    let redis = socketio_redis.cloned().or_else(|| optional_redis.cloned());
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
