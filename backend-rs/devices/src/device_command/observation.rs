//! Fixed connection commands for the authenticated device command endpoint.

use super::{
    DeviceCommandRequest, DeviceCommandResponse, DevicesState, FastApiError, Value,
    device_command_error,
};

const CANCEL: &str = "runtime.connections.subscriptions.cancel";
const REFRESH: &str = "runtime.connections.observations.refresh";

#[async_trait::async_trait]
pub trait ObservationRpc: Send + Sync {
    async fn call(
        &self,
        state: &DevicesState,
        owner: i64,
        device: &str,
        command: ObservationCommand,
    ) -> Result<Value, FastApiError>;
}

#[derive(Debug)]
pub struct ObservationCommand {
    method: &'static str,
    payload: Value,
    timeout: i64,
}

impl ObservationCommand {
    pub fn is_subscription_method(method: &str) -> bool {
        matches!(method, CANCEL | REFRESH)
    }

    pub fn into_rpc(self) -> (&'static str, Value, i64) {
        (self.method, self.payload, self.timeout)
    }

    pub(super) async fn execute(
        self,
        state: &DevicesState,
        owner: i64,
        device: &str,
    ) -> Result<DeviceCommandResponse, FastApiError> {
        let method = self.method;
        let key = if Self::is_subscription_method(method) {
            Some(
                self.payload["subscriptionKey"]
                    .as_str()
                    .ok_or_else(|| device_command_error("A subscription is required"))?
                    .to_owned(),
            )
        } else {
            None
        };
        let started = std::time::Instant::now();
        let receipt = state
            .observation_rpc
            .call(state, owner, device, self)
            .await?;
        match key {
            Some(key) => confirmed_receipt(method, &key, receipt, started.elapsed()),
            None => Ok(DeviceCommandResponse::observation(
                receipt,
                started.elapsed(),
            )),
        }
    }

    pub(super) fn parse(request: &DeviceCommandRequest) -> Result<Option<Self>, FastApiError> {
        let method = match request.command_key.as_str() {
            "connection_subscription_cancel" => CANCEL,
            "connection_observation_refresh" => REFRESH,
            "connection_observer_start" => "runtime.connections.observers.start",
            "connection_observer_renew" => "runtime.connections.observers.renew",
            "connection_observer_refresh" => "runtime.connections.observers.refresh",
            "connection_observer_stop" => "runtime.connections.observers.stop",
            _ => return Ok(None),
        };
        let payload = match (
            Self::is_subscription_method(method),
            request.args.as_slice(),
        ) {
            (true, [task, key]) if !task.trim().is_empty() && !key.trim().is_empty() => {
                serde_json::json!({"taskId": task, "subscriptionKey": key})
            }
            (true, _) => {
                return Err(device_command_error(
                    "A conversation and subscription are required",
                ));
            }
            (false, [body]) => serde_json::from_str::<Value>(body)
                .ok()
                .filter(Value::is_object)
                .ok_or_else(|| device_command_error("One observation request is required"))?,
            (false, _) => return Err(device_command_error("One observation request is required")),
        };
        Ok(Some(Self {
            method,
            payload,
            timeout: request.timeout_seconds,
        }))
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
        return Err(device_command_error(
            "Runtime did not confirm the subscription command",
        ));
    }
    Ok(DeviceCommandResponse::observation(receipt, elapsed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(key: &str, args: Value) -> Result<Option<ObservationCommand>, FastApiError> {
        let request = DeviceCommandRequest::validated(&json!({
            "command_key":key, "args":args, "timeout_seconds":45,
            "method":"runtime.tasks.send", "env":{"OTHER":"value"},
        }))?;
        ObservationCommand::parse(&request)
    }

    #[test]
    fn subscription_commands_require_an_exact_task_and_subscription() {
        assert!(crate::registered_routes().contains(&("/api/devices/:device_id/commands", 1 << 5)));
        assert!(parse("git_status", json!([])).unwrap().is_none());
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
            let command = parse(key, json!(["task", " watch "])).unwrap().unwrap();
            assert_eq!(
                command.into_rpc(),
                (
                    method,
                    json!({"taskId":"task","subscriptionKey":" watch "}),
                    45
                )
            );
            for args in [
                json!([]),
                json!(["a"]),
                json!([" ", "b"]),
                json!(["a", ""]),
                json!(["a", "b", "c"]),
            ] {
                assert_eq!(
                    parse(key, args).unwrap_err().status(),
                    brz_http_server::StatusCode::BAD_REQUEST
                );
            }
        }
    }

    #[test]
    fn observer_payload_cannot_select_a_runtime_method() {
        let body = json!({"consumerKey":"window", "method":"runtime.tasks.send"});
        for op in ["start", "renew", "refresh", "stop"] {
            let key = format!("connection_observer_{op}");
            let command = parse(&key, json!([body.to_string()])).unwrap().unwrap();
            let (method, payload, _) = command.into_rpc();
            assert_eq!(method, format!("runtime.connections.observers.{op}"));
            assert_eq!(payload, body);
            assert!(parse(&key, json!(["[]"])).is_err());
            assert!(parse(&key, json!(["{}", "{}"])).is_err());
        }
        assert!(
            parse("connection_observer_send", json!(["{}"]))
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
