//! Publish committed Issue activity changes to their existing recipients.

use super::*;

pub(in crate::socketio) async fn publish_item_change(
    state: &crate::state::AppState,
    runtime: &std::sync::Arc<crate::socketio::runtime::SocketRuntime>,
    item_id: &str,
    actor_user_id: i64,
) {
    publish_item_change_with_reason(state, runtime, item_id, actor_user_id, "project_chat").await;
}

pub(in crate::socketio) async fn publish_item_change_with_reason(
    state: &crate::state::AppState,
    runtime: &crate::socketio::runtime::SocketRuntime,
    item_id: &str,
    actor_user_id: i64,
    reason: &str,
) {
    publish_change(state, Some(runtime), item_id, actor_user_id, reason).await;
}

pub(in crate::socketio) async fn publish_transcript_change(
    state: &crate::state::AppState,
    runtime: &crate::socketio::runtime::SocketRuntime,
    project_id: &str,
    item_id: &str,
    owner: i64,
) {
    // A native transcript can contain private turns on the same Issue binding.
    // Only the verified native owner may automatically refresh that transcript.
    let payload = json!({"projectId": project_id, "itemId": item_id});
    if let Err(error) = runtime
        .emitters()
        .project_transcript_changed(owner, &payload)
        .await
    {
        tracing::warn!(%error, owner, "Project transcript change local delivery failed");
    }
    crate::socketio::device_lifecycle::publish_room_event(
        state,
        wegent_socket_adapter::PROJECT_TRANSCRIPT_CHANGED_EVENT,
        &payload,
        wegent_socket_adapter::RUNTIME_NAMESPACE,
        &wegent_socket_adapter::runtime_user_room(owner),
    )
    .await;
}

pub(crate) async fn publish_committed_item_change(
    state: &crate::state::AppState,
    item_id: &str,
    actor_user_id: i64,
    reason: &str,
) {
    publish_change(state, None, item_id, actor_user_id, reason).await;
}

async fn publish_change(
    state: &crate::state::AppState,
    runtime: Option<&crate::socketio::runtime::SocketRuntime>,
    item_id: &str,
    actor_user_id: i64,
    reason: &str,
) {
    let recipients = state
        .mysql
        .with_transaction(async |transaction| {
            changed_item_recipients(transaction, item_id, actor_user_id).await
        })
        .await;
    let Ok(Some(recipients)) = recipients else {
        return;
    };
    let payload = json!({
        "projectId": recipients.project_id,
        "itemId": item_id,
        "version": recipients.version,
        "reason": reason,
    });
    for user_id in recipients.users {
        let room = wegent_socket_adapter::runtime_user_room(user_id);
        if let Some(runtime) = runtime {
            if let Err(error) = runtime
                .emitters()
                .loop_item_changed(user_id, &payload)
                .await
            {
                tracing::warn!(%error, room, "loop item changed local delivery failed");
            }
        } else {
            crate::socketio::runtime::deliver_local_emit(
                crate::socketio::device_runtime_event::RUNTIME_NAMESPACE,
                wegent_socket_adapter::LOOP_ITEM_CHANGED_EVENT,
                &room,
                None,
                &payload,
            )
            .await;
        }
        crate::socketio::device_lifecycle::publish_room_event(
            state,
            wegent_socket_adapter::LOOP_ITEM_CHANGED_EVENT,
            &payload,
            crate::socketio::device_runtime_event::RUNTIME_NAMESPACE,
            &room,
        )
        .await;
    }
}
