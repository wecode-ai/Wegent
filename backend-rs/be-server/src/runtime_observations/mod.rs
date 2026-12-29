// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bind Runtime observation routes and jobs to the gateway's services.

use crate::config::AuthConfig;
use crate::socketio_rpc::SocketIoRpc;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::{sync::Arc, time::Duration};

use serde_json::Value;
use wegent_runtime_observations::{ObservationJobState, ObservationRpc, ObservationState};

use crate::{AppState, background_jobs::project::runtime_rpc};

pub(crate) fn state(mysql: &MysqlService, auth_config: &AuthConfig) -> ObservationState {
    ObservationState {
        mysql: mysql.clone(),
        auth: auth_config.clone(),
    }
}

pub(crate) fn job_state(app: &AppState) -> ObservationJobState {
    ObservationJobState {
        observations: state(&app.mysql, &app.auth),
        background_jobs: app.background_jobs.clone(),
        runtime_rpc: Arc::new(OwnedRuntimeRpc {
            mysql: app.mysql.clone(),
            redis: app.redis.clone(),
            socketio_rpc: app.socketio_rpc.clone(),
        }),
    }
}

struct OwnedRuntimeRpc {
    mysql: MysqlService,
    redis: Option<RedisService>,
    socketio_rpc: Option<Arc<SocketIoRpc>>,
}

#[async_trait::async_trait]
impl ObservationRpc for OwnedRuntimeRpc {
    async fn call(
        &self,
        owner: i64,
        device: &str,
        method: &str,
        payload: Value,
        timeout: Duration,
    ) -> anyhow::Result<Value> {
        runtime_rpc::call(
            &self.mysql,
            self.redis.as_ref(),
            &self.socketio_rpc,
            owner,
            device,
            method,
            payload,
            timeout,
        )
        .await
    }
}

#[cfg(test)]
mod collector_mysql_tests;
#[cfg(test)]
mod mysql_tests;

#[test]
fn routes_are_registered() {
    let registered = wegent_runtime_observations::registered_routes();
    for (method, path) in [
        (http::Method::POST, "/api/runtime-observations/command"),
        (http::Method::POST, "/api/runtime-observations/collector"),
        (
            http::Method::POST,
            "/api/internal/runtime-observations/command",
        ),
        (
            http::Method::GET,
            "/api/internal/runtime-observations/accounts",
        ),
    ] {
        let registrations = registered
            .iter()
            .filter(|(route, _)| *route == path)
            .count();
        let gateway_registrations =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)().iter())
                .filter(|route| route.path == path)
                .count();
        assert_eq!(registrations + gateway_registrations, 1, "{method} {path}");
        assert_eq!(registrations, 1, "{method} {path} belongs to observations");
    }
}
