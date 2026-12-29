// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bind Socket.IO Runtime calls to the application's transport handles.

use crate::config::AuthConfig;
use crate::socketio_rpc::SocketIoRpc;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_runtime_work::{RuntimeExecutionProxy, RuntimeRequestServices, RuntimeRpcServices};

/// Dependencies shared by device continuations and IM runtime commands.
pub struct RuntimeResources {
    pub(crate) requests: Arc<wegent_execution_request::RequestServices>,
    pub(crate) devices: Arc<wegent_devices::DevicesState>,
    pub(crate) attachment_http: brz_http::Client,
    pub(crate) attachment_upload: Arc<dyn crate::attachments::upload::AttachmentUploadBackend>,
}

impl RuntimeResources {
    pub(crate) fn services(&self) -> RuntimeRequestServices<'_> {
        request_services(
            &self.requests.mysql,
            self.requests.redis.as_ref(),
            &self.requests.auth,
            &self.devices.socketio_rpc,
            self.devices.socketio_redis.as_ref(),
        )
    }
}

impl crate::AppState {
    pub fn runtime_resources(&self) -> Arc<RuntimeResources> {
        Arc::new(RuntimeResources {
            requests: self.execution_requests().clone(),
            devices: self.devices().clone(),
            attachment_http: self.attachment_http.clone(),
            attachment_upload: self.attachment_upload.clone(),
        })
    }
}

pub(crate) fn transport<'a>(
    redis: Option<&'a RedisService>,
    socketio_rpc: &'a Option<Arc<SocketIoRpc>>,
    socketio_redis: Option<&'a RedisService>,
) -> RuntimeRpcServices<'a> {
    RuntimeRpcServices {
        redis,
        publish_redis: socketio_redis.or(redis),
        socketio_rpc: socketio_rpc.as_deref(),
    }
}

pub(crate) fn request_services<'a>(
    mysql: &'a MysqlService,
    redis: Option<&'a RedisService>,
    auth_config: &'a AuthConfig,
    socketio_rpc: &'a Option<Arc<SocketIoRpc>>,
    socketio_redis: Option<&'a RedisService>,
) -> RuntimeRequestServices<'a> {
    RuntimeRequestServices {
        auth: auth_config,
        mysql,
        transport: transport(redis, socketio_rpc, socketio_redis),
        proxy: &AccountProxy,
    }
}

pub(crate) struct AccountProxy;

#[async_trait::async_trait]
impl RuntimeExecutionProxy for AccountProxy {
    async fn execution_proxy_url(&self, mysql: &MysqlService, user_id: i32) -> Option<String> {
        crate::users_me_proxy_config::execution_proxy_url(mysql, user_id)
            .await
            .ok()
    }
}

#[test]
fn runtime_work_handlers_are_registered_once() {
    use http::Method;

    let registered = wegent_runtime_work::registered_routes();
    // Method bits: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    const POST: u16 = 1 << 5;
    const PUT: u16 = 1 << 6;
    for (method, bit, path) in [
        (Method::GET, GET, "/api/runtime-work"),
        (Method::POST, POST, "/api/runtime-work/send"),
        (Method::POST, POST, "/api/runtime-work/transcript"),
        (Method::POST, POST, "/api/runtime-work/transcript/search"),
        (
            Method::POST,
            POST,
            "/api/runtime-work/project-task-snapshot",
        ),
        (Method::POST, POST, "/api/runtime-work/goal/get"),
        (Method::POST, POST, "/api/runtime-work/goal/set"),
        (Method::POST, POST, "/api/runtime-work/goal/clear"),
        (
            Method::POST,
            POST,
            "/api/runtime-work/archived-conversations/delete-bulk",
        ),
        (
            Method::POST,
            POST,
            "/api/runtime-work/archived-conversations/delete",
        ),
        (
            Method::POST,
            POST,
            "/api/runtime-work/archived-conversations/archive-project",
        ),
        (
            Method::POST,
            POST,
            "/api/runtime-work/archived-conversations/archive",
        ),
        (
            Method::POST,
            POST,
            "/api/runtime-work/archived-conversations/list",
        ),
        (Method::GET, GET, "/api/runtime-work/im-notifications"),
        (
            Method::PUT,
            PUT,
            "/api/runtime-work/im-notifications/presence",
        ),
    ] {
        assert_eq!(
            registered
                .iter()
                .filter(|(route, methods)| *route == path && methods & bit != 0)
                .count(),
            1,
            "{method} {path}",
        );
    }
}

pub(crate) struct DeviceRuntime(pub(crate) AuthConfig);

impl DeviceRuntime {
    fn services<'a>(
        &'a self,
        state: &'a wegent_devices::DevicesState,
    ) -> RuntimeRequestServices<'a> {
        RuntimeRequestServices {
            auth: &self.0,
            mysql: &state.mysql,
            transport: state.into(),
            proxy: &AccountProxy,
        }
    }
}

#[async_trait::async_trait]
impl wegent_devices::device_command::ObservationRpc for DeviceRuntime {
    async fn call(
        &self,
        state: &wegent_devices::DevicesState,
        owner: i64,
        device: &str,
        command: wegent_devices::device_command::ObservationCommand,
    ) -> Result<serde_json::Value, crate::http_compat::FastApiError> {
        use crate::http_compat::FastApiError;
        use brz_http_server::StatusCode;
        use wegent_runtime_work::CallFailure;

        let (method, payload, timeout) = command.into_rpc();
        wegent_runtime_work::call_owned_runtime(
            &self.services(state),
            owner,
            device,
            method,
            payload,
            timeout,
            false,
            None,
        )
        .await
        .map_err(|failure| match failure {
            CallFailure::Rpc(error) if error.code == "device_not_found" => {
                FastApiError::detail(StatusCode::NOT_FOUND, "Device not found or access denied")
            }
            CallFailure::Rpc(error) => FastApiError::detail(
                StatusCode::BAD_REQUEST,
                format!("{}: {}", error.code, error.message),
            ),
            CallFailure::Internal => FastApiError::unhandled(),
        })
    }
}

#[async_trait::async_trait]
impl wegent_devices::device_upgrade::CapacityProbe for DeviceRuntime {
    async fn capacity(
        &self,
        state: &wegent_devices::DevicesState,
        owner: i64,
        route: &str,
    ) -> Option<serde_json::Value> {
        wegent_runtime_work::call_owned_runtime(
            &self.services(state),
            owner,
            route,
            "runtime.capacity.get",
            serde_json::json!({}),
            5,
            false,
            None,
        )
        .await
        .ok()
    }
}
