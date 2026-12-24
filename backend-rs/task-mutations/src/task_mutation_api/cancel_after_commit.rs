// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! A local cancellation has no runtime callback. Publish its committed state
//! to the same application subscribers with the already authenticated owner.

use std::pin::Pin;

use crate::TaskMutationsState;

/// Application-owned task completion handlers, awaited in the request.
pub trait CancelledTaskPublisher: Send + Sync {
    fn send_device_cancel(
        &self,
        task: i64,
        subtask: i64,
        user: i64,
        device: String,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>>;
    fn device_cancel_callback(
        &self,
        task: i64,
        subtask: i64,
        result: serde_json::Value,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
    fn publish_cancelled(
        &self,
        task_id: i64,
        subtask_id: i64,
        user_id: i64,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

/// `publish_task_cancelled_events` delivers one event per finalized assistant.
/// Handler failures are logged by the subscribers and cannot undo the commit.
pub(super) async fn publish_cancelled(
    state: &TaskMutationsState,
    task_id: i64,
    subtask_id: i64,
    user_id: i64,
) {
    let Some(publisher) = state.cancelled_tasks.upgrade() else {
        tracing::warn!("cancelled task handlers unavailable during shutdown");
        return;
    };
    publisher
        .publish_cancelled(task_id, subtask_id, user_id)
        .await;
}
