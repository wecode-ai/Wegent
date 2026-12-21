// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bind Socket.IO Runtime calls to the application's transport handles.

use wegent_runtime_work::{RuntimeExecutionProxy, RuntimeRequestServices, RuntimeRpcServices};

use crate::AppState;

pub(crate) fn transport(app: &AppState) -> RuntimeRpcServices<'_> {
    RuntimeRpcServices {
        redis: app.redis.as_ref(),
        publish_redis: app.socketio_redis.as_ref().or(app.redis.as_ref()),
        socketio_rpc: app.socketio_rpc.as_deref(),
    }
}

pub(crate) fn request_services(app: &AppState) -> RuntimeRequestServices<'_> {
    RuntimeRequestServices {
        auth: &app.auth,
        mysql: &app.mysql,
        transport: transport(app),
        proxy: &AccountProxy,
    }
}

pub(crate) struct AccountProxy;

#[async_trait::async_trait]
impl RuntimeExecutionProxy for AccountProxy {
    async fn execution_proxy_url(
        &self,
        mysql: &brz_mysql::MysqlService,
        user_id: i32,
    ) -> Option<String> {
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

pub(crate) struct CapacityProbe(pub(crate) crate::config::AuthConfig);

#[async_trait::async_trait]
impl wegent_devices::device_upgrade::CapacityProbe for CapacityProbe {
    async fn capacity(
        &self,
        state: &wegent_devices::DevicesState,
        owner: i64,
        route: &str,
    ) -> Option<serde_json::Value> {
        let services = RuntimeRequestServices {
            auth: &self.0,
            mysql: &state.mysql,
            transport: state.into(),
            proxy: &AccountProxy,
        };
        wegent_runtime_work::call_owned_runtime(
            &services,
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
