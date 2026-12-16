// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use serde_json::{Value, json};
use wegent_device_lifecycle::device_lifecycle::publish_room_event;

use crate::{
    socketio::{
        device_runtime_event::{RUNTIME_EVENT, RUNTIME_NAMESPACE},
        runtime::deliver_local_emit,
    },
    state::AppState,
};

async fn publish(state: &AppState, event: &str, user: i64, payload: &Value) {
    let room = format!("wework-runtime:user:{user}");
    deliver_local_emit(RUNTIME_NAMESPACE, event, &room, None, payload).await;
    publish_room_event(
        state.socketio_redis.as_ref().or(state.redis.as_ref()),
        event,
        payload,
        RUNTIME_NAMESPACE,
        &room,
    )
    .await;
}

pub(super) async fn assignments_changed(state: &AppState, mut users: [Option<i32>; 2]) {
    users.sort_unstable();
    let mut last = None;
    for user in users.into_iter().flatten().filter(|id| *id != 0) {
        if last == Some(user) {
            continue;
        }
        let payload = json!({
            "event": "wework.issue.assignments.changed",
            "payload": {"userId": user}
        });
        publish(state, RUNTIME_EVENT, i64::from(user), &payload).await;
        last = Some(user);
    }
}

pub(super) async fn robot_creator(
    state: &AppState,
    project_id: &str,
    recipient: i64,
    agent_id: &str,
) {
    let payload = json!({"projectId": project_id, "agentId": agent_id});
    publish(state, "queue:task_assigned", recipient, &payload).await;
}
