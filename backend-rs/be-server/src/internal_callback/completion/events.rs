// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `TaskCompletedEvent` fan-out (`app/core/events.py`, `app/main.py:419-446`).
//!
//! The source registers four handlers and dispatches them concurrently with
//! `asyncio.gather`, so their relative order is not contractual. They run here
//! with database projections before external notifications inside the request.
use crate::task_view_state::CompletionHooks;
use brz_mysql::{Mysql, MysqlRow};
use brz_redis::Redis;

use super::Completion;
use super::TaskCompletedEvent;
use super::handlers;
use super::task_column;
use crate::task_store_statements::active_task_projection_statement;

/// `StatusUpdatingEmitter._resolve_owner_user_id`
/// (`app/services/execution/emitters/status_updating.py:125-136`): the owner of
/// the task in the `is_active_query()` states, read before the event is
/// published so every handler receives it.
pub(super) async fn resolve_owner_user_id<M: Mysql>(
    mysql: &M,
    task_table: &str,
    task_id: i64,
) -> Option<i64> {
    let row: MysqlRow = mysql
        .route(crate::task_routing::ByTaskId(task_id as u64))
        .fetch_optional(active_task_projection_statement(task_table), (task_id,))
        .await
        .ok()
        .flatten()?;
    task_column::<i64>(&row, "user_id")
}

/// `event_bus.publish(TaskCompletedEvent(...))`.
///
/// `_publish_task_completed_event` skips the whole publish when the owner read
/// finds no row, so the handlers below only run for a resolved owner.
pub(crate) async fn publish_task_completed<M: Mysql, R: Redis>(
    ctx: &Completion<'_, M, R>,
    task_id: i64,
    subtask_id: i64,
    status: &str,
    result: Option<&serde_json::Value>,
    error: Option<&str>,
    subscription_stream: bool,
) {
    let task_table =
        match super::resolve_tables(ctx.storage().task_store, ctx.tables, task_id).await {
            Ok((task_table, _)) => task_table,
            Err(error) => {
                tracing::warn!(%error, task_id, "task completion table read failed");
                return;
            }
        };
    let Some(user_id) = resolve_owner_user_id(ctx.mysql, &task_table, task_id).await else {
        tracing::warn!(task_id, "no task owner; TaskCompletedEvent not published");
        return;
    };
    publish_task_completed_for_owner(
        ctx,
        task_id,
        subtask_id,
        user_id,
        status,
        result,
        error,
        subscription_stream,
    )
    .await;
}

/// `DeviceNamespace._publish_task_completed_event`: publish with the owner the
/// caller already knows.
///
/// The device path takes `user_id` from the authenticated session and does not
/// read the task owner before publishing, so this variant keeps that exact
/// statement sequence.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn publish_task_completed_for_owner<M: Mysql, R: Redis>(
    ctx: &Completion<'_, M, R>,
    task_id: i64,
    subtask_id: i64,
    user_id: i64,
    status: &str,
    result: Option<&serde_json::Value>,
    error: Option<&str>,
    subscription_stream: bool,
) {
    let event = TaskCompletedEvent {
        dispatch_rejected: false,
        task_id,
        user_id,
        status,
        subtask_id,
        result,
        error,
    };
    dispatch(ctx, &event, subscription_stream).await;
}

/// `event_bus.publish(TaskCompletedEvent(...))`'s handler fan-out.
pub(super) async fn dispatch<M: Mysql, R: Redis>(
    ctx: &Completion<'_, M, R>,
    event: &TaskCompletedEvent<'_>,
    subscription_stream: bool,
) {
    handlers::pet::handle_task_completed_for_pet(ctx, event).await;
    let notify = async {
        handlers::project_automation::handle_project_automation_task_completed(ctx, event).await;
        handlers::channel::handle_channel_task_completed(ctx, event).await;
    };
    if event.inline_cleanup() {
        // Inline cleanup can await sandbox deletion. Let the other event handlers
        // proceed while it is pending, as in the Source event bus.
        tokio::join!(
            handlers::subscription::handle_task_completed(ctx, event, subscription_stream),
            notify
        );
    } else {
        handlers::subscription::handle_task_completed(ctx, event, subscription_stream).await;
        notify.await;
        handlers::code_wiki::conclude_code_wiki_run(ctx, event).await;
    }
}

impl TaskCompletedEvent<'_> {
    /// Source awaits cleanup inside the event bus. Live callbacks retain
    /// supervised deletion so a slow runtime cannot stall the HTTP response.
    pub(crate) fn inline_cleanup(&self) -> bool {
        self.is_background_failure()
    }

    pub(crate) fn is_background_failure(&self) -> bool {
        self.dispatch_rejected
            || self.status == "FAILED"
                && matches!(
                    self.result.and_then(|r| r["error_type"].as_str()),
                    Some(
                        "executor_not_started" | "executor_missing" | "executor_heartbeat_timeout"
                    )
                )
    }
}

impl wegent_task_mutations::CancelledTaskPublisher for CompletionHooks {
    fn send_device_cancel(
        &self,
        task: i64,
        subtask: i64,
        user: i64,
        device: String,
    ) -> std::pin::Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async move {
            let Ok(Some(route)) = crate::device_identity::resolve_runtime_route_identity(
                &self.mutations.views.mysql,
                user,
                &device,
            )
            .await
            else {
                return false;
            };
            let Some(redis) = self
                .socketio_redis
                .as_ref()
                .or(self.mutations.views.redis.as_ref())
            else {
                return false;
            };
            let message = crate::socketio_emit::device_execution_message(
                "task:cancel",
                &serde_json::json!({"task_id":task,"subtask_id":subtask}),
                "/local-executor",
                &format!("device:{user}:{}", route.runtime_device_id),
            );
            redis.publish::<_, _>("socketio", message).await.is_ok()
        })
    }
    fn device_cancel_callback(
        &self,
        task: i64,
        subtask: i64,
        result: serde_json::Value,
    ) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            use crate::internal_callback::{
                event::{EventType, ExecutionEvent},
                session,
            };
            if let Some(redis) = self.mutations.views.redis.as_ref() {
                let mut event = ExecutionEvent::new(EventType::Cancelled, task, subtask);
                event.result = Some(result);
                if let Err(error) = session::publish_callback_event(redis, subtask, &event).await {
                    tracing::warn!(%error,subtask,"device cancellation callback failed");
                }
            }
        })
    }
    fn publish_cancelled(
        &self,
        task_id: i64,
        subtask_id: i64,
        user_id: i64,
    ) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            let Some(redis) = self.mutations.views.redis.as_ref() else {
                tracing::warn!(
                    "task cancellation subscribers require the application Redis service"
                );
                return;
            };
            let ctx = Completion {
                hooks: Some(self),
                mysql: &self.mutations.views.mysql,
                redis,
                tables: crate::internal_callback::tables(&self.mutations.views.task_store),
                executor_manager: &self.mutations.executor_manager,
            };
            let event = TaskCompletedEvent {
                task_id,
                subtask_id,
                user_id,
                status: "CANCELLED",
                result: None,
                error: None,
                dispatch_rejected: false,
            };
            // Local cancellation publishes the event directly. Pet rewards only
            // apply to successful turns. Scheduled wiki execution recovery is
            // part of the subscription lookup. The project handler's synchronous
            // database work completes before the channel callbacks resume.
            handlers::subscription::handle_task_completed(&ctx, &event, false).await;
            handlers::project_automation::handle_project_automation_task_completed(&ctx, &event)
                .await;
            handlers::channel::handle_channel_task_completed(&ctx, &event).await;
        })
    }
}

#[cfg(test)]
#[tokio::test]
async fn local_cancellation_visits_registered_handlers_with_the_known_owner() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
    use crate::sql_test_support::redis_lease::RedisLease;
    use std::sync::Arc;

    let db = MysqlRows::start_results(|_| (vec![("id", Value::I64(0))], vec![])).await;
    let lease = RedisLease::start().await;
    let mut app = crate::app_test_support::app(db.mysql.clone());
    Arc::get_mut(&mut app).unwrap().redis = Some(
        brz_redis::RedisService::single(&lease.address)
            .await
            .unwrap(),
    );
    let mutations = app.completion_hooks().mutations.clone();
    mutations
        .cancelled_tasks
        .upgrade()
        .unwrap()
        .publish_cancelled(42, 73, 7)
        .await;

    let requests = db.requests();
    assert!(
        requests
            .iter()
            .any(|q| q.sql.eq_ignore_ascii_case("ROLLBACK"))
    );
    assert!(
        !requests
            .iter()
            .any(|q| q.sql.eq_ignore_ascii_case("COMMIT"))
    );
    let reads: Vec<_> = requests
        .iter()
        .filter(|q| q.sql.starts_with("SELECT "))
        .collect();
    assert_eq!(reads.len(), 5, "{requests:?}");
    assert!(reads.iter().all(|q| q.first_integer == Some(42)));
    assert!(
        reads[0]
            .sql
            .contains("background_executions.status IN ('PENDING', 'RUNNING')")
    );
    assert!(
        reads[1]
            .sql
            .contains("ORDER BY background_executions.id DESC")
    );
    assert!(reads[2].sql.contains("ORDER BY wiki_generations.id DESC"));
    assert!(reads[3].sql.contains("tasks.is_active IN (1, 2)"));
    assert!(reads[4].sql.contains("WHERE tasks.id = ?"));
    assert!(!reads[4].sql.contains("AND tasks.kind"));
}
