// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Subscription controls use the owned Runtime RPC, never a configured shell command.

use super::{
    DeviceCommandRequest, DeviceCommandResponse, DeviceKindRow, DevicesState, FastApiError,
    REMOTE_CONTROL_DISABLED_MESSAGE, device_command_error,
};
use crate::device_identity::RuntimeRouteIdentity;
use brz_http_server::StatusCode;
use serde_json::{Value, json};
use std::time::Instant;

const CANCEL: &str = "runtime.connections.subscriptions.cancel";
const REFRESH: &str = "runtime.connections.observations.refresh";

#[async_trait::async_trait]
pub trait SubscriptionRpc: Send + Sync {
    async fn call(
        &self,
        state: &DevicesState,
        owner: i64,
        identity: RuntimeRouteIdentity,
        command: &SubscriptionCommand<'_>,
    ) -> Result<Value, FastApiError>;
}

#[derive(Debug)]
pub struct SubscriptionCommand<'a> {
    method: &'static str,
    task: &'a str,
    key: &'a str,
    timeout_seconds: i64,
}

impl<'a> SubscriptionCommand<'a> {
    pub(super) fn parse(request: &'a DeviceCommandRequest) -> Result<Option<Self>, FastApiError> {
        let method = match request.command_key.as_str() {
            "connection_subscription_cancel" => CANCEL,
            "connection_observation_refresh" => REFRESH,
            _ => return Ok(None),
        };
        match request.args.as_slice() {
            [task, key] if !task.trim().is_empty() && !key.trim().is_empty() => Ok(Some(Self {
                method,
                task,
                key,
                timeout_seconds: request.timeout_seconds,
            })),
            _ => Err(device_command_error(
                "A conversation and subscription are required",
            )),
        }
    }

    pub fn method(&self) -> &'static str {
        self.method
    }

    pub fn envelope(&self) -> Value {
        json!({"method":self.method,"payload":{"taskId":self.task,"subscriptionKey":self.key}})
    }

    pub fn timeout_seconds(&self) -> i64 {
        self.timeout_seconds
    }

    pub(super) async fn execute(
        self,
        state: &DevicesState,
        owner: i64,
        device: &DeviceKindRow,
    ) -> Result<DeviceCommandResponse, FastApiError> {
        let identity = device
            .control_identity()
            .ok_or_else(|| device_command_error(REMOTE_CONTROL_DISABLED_MESSAGE))?;
        let started = Instant::now();
        let receipt = state
            .subscription_rpc
            .call(state, owner, identity, &self)
            .await?;
        confirmed_receipt(self.method, self.key, receipt, started.elapsed())
    }
}

fn confirmed_receipt(
    method: &str,
    key: &str,
    receipt: Value,
    elapsed: std::time::Duration,
) -> Result<DeviceCommandResponse, FastApiError> {
    let subscription = &receipt["subscription"];
    if receipt["success"] == false
        || subscription["subscription_key"] != key
        || (method == CANCEL && subscription["status"] != "cancelled")
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Runtime did not confirm the subscription command",
        ));
    }
    Ok(DeviceCommandResponse::runtime_receipt(receipt, elapsed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscription_controls_require_two_exact_identities_and_ignore_extra_fields() {
        let request = |key: &str, args: Value| {
            DeviceCommandRequest::validated(&json!({
                "command_key":key, "args":args, "method":"runtime.tasks.send", "env":{"OTHER":"value"}
            })).unwrap()
        };
        for (key, method) in [
            (
                "connection_subscription_cancel",
                "runtime.connections.subscriptions.cancel",
            ),
            (
                "connection_observation_refresh",
                "runtime.connections.observations.refresh",
            ),
        ] {
            let valid = request(key, json!(["task", " key "]));
            let command = SubscriptionCommand::parse(&valid).unwrap().unwrap();
            assert_eq!(
                command.envelope(),
                json!({"method":method, "payload":{"taskId":"task","subscriptionKey":" key "}})
            );
            for args in [
                json!([]),
                json!(["task"]),
                json!([" ", "key"]),
                json!(["task", ""]),
                json!(["task", "key", "extra"]),
            ] {
                assert_eq!(
                    SubscriptionCommand::parse(&request(key, args))
                        .unwrap_err()
                        .status(),
                    StatusCode::BAD_REQUEST
                );
            }
        }
        assert!(
            SubscriptionCommand::parse(&request("git_status", json!([])))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn cancellation_needs_a_matching_confirmed_receipt() {
        let confirm =
            |receipt| confirmed_receipt(CANCEL, "watch", receipt, std::time::Duration::ZERO);
        let receipt = json!({"subscription":{"subscription_key":"watch","status":"cancelled"}});
        let response = serde_json::to_value(confirm(receipt.clone()).unwrap()).unwrap();
        assert_eq!(response["success"], true);
        assert_eq!(response["stdout"], receipt);
        for invalid in [
            json!({"success":false, "subscription":receipt["subscription"]}),
            json!({"subscription":{"subscription_key":"other","status":"cancelled"}}),
            json!({"subscription":{"subscription_key":"watch","status":"armed"}}),
            json!({}),
        ] {
            assert!(confirm(invalid).is_err());
        }
    }
}
