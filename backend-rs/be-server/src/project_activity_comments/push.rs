// SPDX-License-Identifier: Apache-2.0

use std::sync::LazyLock;

use brz_redis::{Redis, RedisService};
use serde_json::{Value, json};
use wegent_device_lifecycle::device_lifecycle::publish_room_event;

use super::repository::ChangeRecipients;
use crate::socketio::device_runtime_event::{
    PROJECT_CHAT_CREATED_EVENT, RUNTIME_NAMESPACE, project_chat_room,
};
use crate::socketio::runtime::deliver_local_emit;
use crate::{json_compat, socketio_emit};
use wegent_socket_adapter::LOOP_ITEM_CHANGED_EVENT;

/// Schedule post-commit invalidations on their own task, in recipient order.
pub(crate) fn queue_item_changes(
    redis: Option<RedisService>,
    item_id: &str,
    recipients: ChangeRecipients,
    reason: &str,
) {
    if recipients.users.is_empty() {
        return;
    }
    let payload = json!({
        "projectId": recipients.project_id,
        "itemId": item_id,
        "version": recipients.version,
        "reason": reason,
    });
    let context = brz_http_server::Context::current();
    tokio::spawn(async move {
        context
            .scope(async move {
                for user_id in recipients.users {
                    let room = format!("wework-runtime:user:{user_id}");
                    publish(redis.as_ref(), LOOP_ITEM_CHANGED_EVENT, &room, &payload).await;
                }
            })
            .await
    });
}

/// The Source writes this message through a separate Redis publisher while
/// the Socket.IO loop is still notifying individual recipients.
pub(crate) async fn publish_created_message(redis: Option<&RedisService>, view: &Value) {
    let project_id = view["projectId"].as_str().unwrap_or_default();
    let task_id = view["taskId"].as_str();
    let room = project_chat_room(project_id, task_id);
    let Some(redis) = redis else {
        deliver_local_emit(
            RUNTIME_NAMESPACE,
            PROJECT_CHAT_CREATED_EVENT,
            &room,
            None,
            view,
        )
        .await;
        return;
    };
    // project_chat.push._publish_manager is a process-wide write-only manager.
    // Local sockets receive its Redis broadcast through the server adapter.
    static WRITER_ID: LazyLock<String> = LazyLock::new(socketio_emit::uuid4_hex);
    let data = format!("[{}]", json_compat::python_json_value(view));
    let message = socketio_emit::emit_from_writer(
        &WRITER_ID,
        PROJECT_CHAT_CREATED_EVENT,
        &data,
        RUNTIME_NAMESPACE,
        &room,
    );
    if let Err(error) = redis
        .publish(socketio_emit::SOCKETIO_CHANNEL, message)
        .await
    {
        tracing::error!(%error, room, "Project chat message publish failed");
    }
}

async fn publish(redis: Option<&RedisService>, event: &str, room: &str, payload: &Value) {
    deliver_local_emit(RUNTIME_NAMESPACE, event, room, None, payload).await;
    publish_room_event(redis, event, payload, RUNTIME_NAMESPACE, room).await;
}

#[cfg(test)]
mod tests;
