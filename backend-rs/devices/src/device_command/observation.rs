//! Fixed connection commands for the authenticated device command endpoint.

use super::{DeviceCommandRequest, DevicesState, FastApiError, Value, device_command_error};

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
    pub fn into_rpc(self) -> (&'static str, Value, i64) {
        (self.method, self.payload, self.timeout)
    }

    pub(super) fn parse(request: &DeviceCommandRequest) -> Result<Option<Self>, FastApiError> {
        let (method, task_bound) = match request.command_key.as_str() {
            "connection_subscription_cancel" => ("runtime.connections.subscriptions.cancel", true),
            "connection_observation_refresh" => ("runtime.connections.observations.refresh", true),
            "connection_observer_start" => ("runtime.connections.observers.start", false),
            "connection_observer_renew" => ("runtime.connections.observers.renew", false),
            "connection_observer_refresh" => ("runtime.connections.observers.refresh", false),
            "connection_observer_stop" => ("runtime.connections.observers.stop", false),
            _ => return Ok(None),
        };
        let payload = match (task_bound, request.args.as_slice()) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(key: &str, args: Value) -> Result<Option<ObservationCommand>, FastApiError> {
        let request = DeviceCommandRequest::validated(&json!({
            "command_key":key, "args":args, "timeout_seconds":45,
        }))?;
        ObservationCommand::parse(&request)
    }

    #[test]
    fn subscription_commands_require_an_exact_task_and_subscription() {
        assert!(crate::registered_routes().contains(&("/api/devices/:device_id/commands", 1 << 5)));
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
            let command = parse(key, json!(["task", "watch"])).unwrap().unwrap();
            assert_eq!(
                command.into_rpc(),
                (
                    method,
                    json!({"taskId":"task","subscriptionKey":"watch"}),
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
}
