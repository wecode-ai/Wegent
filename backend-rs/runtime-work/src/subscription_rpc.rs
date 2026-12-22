// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Subscription controls use the owned Runtime RPC, never a configured shell command.

use crate::{
    CallFailure, DevicesState, RuntimeRpcServices, call_runtime_method_envelope,
    device_identity::RuntimeRouteIdentity, http_compat::FastApiError, runtime_rpc,
    runtime_rpc_policy,
};
use brz_http_server::StatusCode;
use serde_json::Value;
use wegent_devices::device_command::SubscriptionCommand;

pub struct SubscriptionRpc;

#[async_trait::async_trait]
impl wegent_devices::device_command::SubscriptionRpc for SubscriptionRpc {
    async fn call(
        &self,
        state: &DevicesState,
        owner: i64,
        identity: RuntimeRouteIdentity,
        command: &SubscriptionCommand<'_>,
    ) -> Result<Value, FastApiError> {
        let transport = RuntimeRpcServices::from(state);
        let route = runtime_rpc::online_route(transport, owner, identity)
            .await
            .map_err(|failure| match *failure {
                CallFailure::Internal => FastApiError::unhandled(),
                CallFailure::Rpc(error) => {
                    FastApiError::detail(StatusCode::BAD_REQUEST, error.message)
                }
            })?;
        if runtime_rpc_policy::authorize(&route, command.method(), false).is_none() {
            return Err(FastApiError::detail(
                StatusCode::BAD_REQUEST,
                runtime_rpc::REMOTE_CONTROL_DISABLED_MESSAGE,
            ));
        }
        let timeout = runtime_rpc::normalize_timeout(command.timeout_seconds()) as u64;
        call_runtime_method_envelope(
            transport,
            owner,
            &route.socket_id,
            command.envelope(),
            timeout,
        )
        .await
        .map_err(|_| FastApiError::detail(StatusCode::BAD_REQUEST, "Subscription command failed"))
    }
}
