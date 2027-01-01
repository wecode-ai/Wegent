// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `app/api/ws/wework_runtime_namespace.py::WeworkRuntimeNamespace`.

use crate::background_jobs::robot::QueueContext;
use crate::config::AuthConfig;
use crate::socketio_rpc::SocketIoRpc;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_project_notifications::IssueImRecipientResolver;

use brz_socket_io::{ClientError, Reply};
use serde_json::{Value, value::RawValue};

use crate::socketio::project_chat_events;
use crate::socketio::runtime::SocketRuntime;
use crate::socketio::runtime_request;

/// `on_runtime_request`: relay one app IPC-style runtime request to an online
/// executor.
#[brz_socket_io::event("runtime:request", namespace = "/wework-runtime")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn request(
    #[payload] data: (Box<RawValue>,),
    #[auth] user: &super::AuthenticatedUser,
    #[session] session: &wegent_runtime_work::Ownership,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
) -> Result<Reply<Value>, ClientError> {
    // The Socket.IO parser borrows map keys when decoding Value directly.
    // Decode the raw JSON argument so escaped workspace binding keys are preserved.
    let data = serde_json::from_str(data.0.get())
        .map_err(|_| ClientError::new("INVALID_PAYLOAD", "Invalid event payload"))?;
    let ack = runtime_request::handle(
        mysql,
        redis.as_ref(),
        auth_config,
        socketio_rpc,
        socketio_redis.as_ref(),
        user.identity(),
        user.credential_expires_at(),
        session,
        data,
    )
    .await?;
    Ok(Reply::payload(ack))
}

/// A device key can relay owned-device reads without admitting a user session.
#[brz_socket_io::event("runtime:request", namespace = "/wework-runtime-read")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn device_read(
    #[payload] data: (Box<RawValue>,),
    #[auth] user: &super::AuthenticatedUser,
    #[session] ownership: &wegent_runtime_work::Ownership,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
) -> Result<Reply<Value>, ClientError> {
    let data: Value = serde_json::from_str(data.0.get())
        .map_err(|_| ClientError::new("INVALID_PAYLOAD", "Invalid event payload"))?;
    if !is_device_read(user.identity().auth_type, &data) {
        return Err(ClientError::new(
            "PERMISSION_DENIED",
            "A personal device key can only relay Runtime reads",
        ));
    }
    let ack = runtime_request::handle(
        mysql,
        redis.as_ref(),
        auth_config,
        socketio_rpc,
        socketio_redis.as_ref(),
        user.identity(),
        None,
        ownership,
        data,
    )
    .await?;
    Ok(Reply::payload(ack))
}

fn is_device_read(auth_type: &str, data: &Value) -> bool {
    auth_type == "api_key"
        && data["method"]
            .as_str()
            .is_some_and(wegent_protocol::is_runtime_read_method)
}

#[cfg(test)]
#[test]
fn device_key_relay_refuses_mutations_and_non_device_identities() {
    use serde_json::json;

    assert!(is_device_read(
        "api_key",
        &json!({"method":"runtime.tasks.list"})
    ));
    assert!(!is_device_read(
        "api_key",
        &json!({"method":"runtime.tasks.send"})
    ));
    assert!(!is_device_read(
        "api_key",
        &json!({"method":"device.execute_command"})
    ));
    assert!(!is_device_read(
        "jwt",
        &json!({"method":"runtime.tasks.list"})
    ));
}

/// `on_project_chat_subscribe`.
#[brz_socket_io::event("wework:project_chat:subscribe", namespace = "/wework-runtime")]
async fn subscribe(
    #[context] context: &brz_socket_io::ConnectionContext,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
    #[payload] data: Value,
    #[auth] user: &super::AuthenticatedUser,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
) -> Result<Reply<Value>, ClientError> {
    project_chat_events::subscribe(
        mysql,
        auth_config,
        attachment_http,
        runtime,
        context.id(),
        user.identity().user_id,
        data,
    )
    .await
}

/// `on_project_chat_unsubscribe`.
#[brz_socket_io::event("wework:project_chat:unsubscribe", namespace = "/wework-runtime")]
async fn unsubscribe(#[payload] data: Value) -> Result<Reply<Value>, ClientError> {
    project_chat_events::unsubscribe(data).await
}

/// `on_project_chat_message_send`.
#[brz_socket_io::event("wework:project_chat:message:send", namespace = "/wework-runtime")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn send_message(
    #[payload] data: Value,
    #[auth] user: &super::AuthenticatedUser,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    #[inject(issue_im_recipient)] issue_im_recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    let identity = user.identity();
    project_chat_events::send(
        mysql,
        redis.as_ref(),
        auth_config,
        attachment_http,
        issue_im_recipient.as_deref(),
        runtime,
        identity.user_id,
        &identity.user_name,
        data,
    )
    .await
}

/// `on_project_chat_agent_start`.
#[brz_socket_io::event("wework:project_chat:agent:start", namespace = "/wework-runtime")]
async fn start_agent(
    #[payload] data: Value,
    #[auth] user: &super::AuthenticatedUser,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    project_chat_events::agent_start(
        mysql,
        redis.as_ref(),
        auth_config,
        attachment_http,
        runtime,
        user.identity().user_id,
        data,
    )
    .await
}

/// `on_project_chat_execution_snapshot`: persist the authenticated device
/// owner's execution facts and return the changed activity views.
#[brz_socket_io::event(
    "wework:project_chat:execution:snapshot",
    namespace = "/wework-runtime"
)]
async fn snapshot(
    #[payload] data: Value,
    #[auth] user: &super::AuthenticatedUser,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(issue_im_recipient)] issue_im_recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    #[inject(runtime)] runtime: &Arc<crate::socketio::runtime::SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    let ack = crate::socketio::project_chat_snapshot::handle(
        mysql,
        redis.as_ref(),
        issue_im_recipient.as_deref(),
        runtime,
        user.identity().user_id,
        &data,
    )
    .await;
    Ok(Reply::payload(ack))
}

/// `on_project_chat_agent_failed`.
#[brz_socket_io::event("wework:project_chat:agent:failed", namespace = "/wework-runtime")]
async fn agent_failed(
    #[payload] data: Value,
    #[auth] user: &super::AuthenticatedUser,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    project_chat_events::agent_failed(
        mysql,
        redis.as_ref(),
        auth_config,
        attachment_http,
        runtime,
        user.identity().user_id,
        data,
    )
    .await
}

/// `on_project_chat_comment_execute`.
#[brz_socket_io::event("wework:project_chat:comment:execute", namespace = "/wework-runtime")]
async fn execute_comment(
    #[payload] data: Value,
    #[auth] user: &super::AuthenticatedUser,
    #[inject(execution_queue)] queue: &QueueContext,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    #[inject(runtime)] runtime: &Arc<crate::socketio::runtime::SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    project_chat_events::comment_execute(
        queue,
        task_store,
        socketio_rpc,
        attachment_http,
        runtime,
        user.identity().user_id,
        data,
    )
    .await
}

const WORKBENCH_EVENT: &str = "wework:workbench:invalidate";

pub(crate) struct WorkbenchEvents(pub Option<RedisService>);

#[async_trait::async_trait]
impl wegent_project_coordination::cloud_projects::WorkbenchPublisher for WorkbenchEvents {
    async fn invalidate(&self, channel: String) {
        use crate::socketio::{
            device_runtime_event::RUNTIME_NAMESPACE, runtime::deliver_local_emit,
        };
        use wegent_device_lifecycle::device_lifecycle::publish_room_event;
        let payload = serde_json::json!({"channel":channel});
        deliver_local_emit(RUNTIME_NAMESPACE, WORKBENCH_EVENT, &channel, None, &payload).await;
        publish_room_event(
            self.0.as_ref(),
            WORKBENCH_EVENT,
            &payload,
            RUNTIME_NAMESPACE,
            &channel,
        )
        .await;
    }
}

#[brz_socket_io::event("wework:workbench:watch", namespace = "/wework-runtime")]
async fn watch_workbench(
    #[context] context: &brz_socket_io::ConnectionContext,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
    #[payload] data: Value,
    #[auth] user: &super::AuthenticatedUser,
    #[inject(mysql)] mysql: &MysqlService,
) -> Result<Reply<Value>, ClientError> {
    let id = data["sessionId"].as_str().unwrap_or_default();
    let uid = i32::try_from(user.identity().user_id)
        .map_err(|_| ClientError::new("INVALID_USER", "Invalid user"))?;
    let channels =
        wegent_project_coordination::cloud_projects::workbench_channels(mysql, uid, id).await;
    let Some(channels) = channels else {
        return Ok(Reply::payload(project_chat_events::ack_error(
            "UNAVAILABLE",
            "Session unavailable",
        )));
    };
    let reply = Reply::payload(serde_json::json!({"ok":true,"result":channels}));
    runtime.emitters().join_rooms(
        wegent_socket_adapter::RUNTIME_NAMESPACE,
        context.id(),
        channels,
    )?;
    Ok(reply)
}

#[brz_socket_io::event("wework:workbench:unwatch", namespace = "/wework-runtime")]
async fn unwatch_workbench(
    #[payload] data: Value,
    #[auth] _user: &super::AuthenticatedUser,
) -> Result<Reply<Value>, ClientError> {
    let mut reply = Reply::payload(serde_json::json!({"ok":true}));
    for room in data
        .as_array()
        .into_iter()
        .flatten()
        .take(3)
        .filter_map(Value::as_str)
    {
        if room.starts_with("workbench:") && room.len() <= 96 {
            reply = reply.leave(room.to_owned());
        }
    }
    Ok(reply)
}
