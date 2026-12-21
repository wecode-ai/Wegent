// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::{
    CallFailure, RuntimeWorkState, auth::SessionUser, http_compat::FastApiError,
    runtime_work_http::services,
};
use brz_http_server::StatusCode;
use serde_json::{Value, json};

#[brz_http_server::get("/api/devices/:device_id/runtime-settings")]
async fn get_runtime_settings(
    #[inject(state)] state: &RuntimeWorkState,
    device_id: String,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let result = crate::call_owned_runtime(
        &services(state),
        user.id.into(),
        &device_id,
        "runtime.capacity.get",
        json!({}),
        30,
        false,
        None,
    )
    .await
    .map_err(|e| match e {
        CallFailure::Rpc(e) => FastApiError::detail(StatusCode::SERVICE_UNAVAILABLE, e.message),
        CallFailure::Internal => FastApiError::unhandled(),
    })?;
    settings(&device_id, &result)
}

fn settings(device: &str, result: &Value) -> Result<Value, FastApiError> {
    let mut response = json!({"device_id":device});
    for (name, v, required) in [
        (
            "max_concurrent_tasks",
            result.get("maxConcurrentTasks").unwrap_or(&result["limit"]),
            true,
        ),
        (
            "max_concurrent_stand_in_tasks",
            &result["maxConcurrentStandInTasks"],
            false,
        ),
        (
            "max_concurrent_agent_tasks",
            &result["maxConcurrentAgentTasks"],
            false,
        ),
    ] {
        if !required && v.is_null() {
            continue;
        }
        if !v.as_i64().is_some_and(|n| (1..=20).contains(&n)) {
            return Err(FastApiError::detail(
                StatusCode::BAD_GATEWAY,
                "Device returned invalid runtime settings",
            ));
        }
        response[name] = v.clone();
    }
    for key in ["active", "queued"] {
        let n = &result[key];
        response[format!("{key}_tasks")] = if n.is_i64() || n.is_u64() {
            n.clone()
        } else {
            json!(i32::from(n == true))
        };
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capacity_limits_and_counts_follow_device_contract() {
        assert_eq!(
            settings("d", &json!({"limit":4,"active":"2","queued":true})).unwrap(),
            json!({"device_id":"d","max_concurrent_tasks":4,"active_tasks":0,"queued_tasks":1})
        );
        let response=settings("d",&json!({"maxConcurrentTasks":1,"maxConcurrentStandInTasks":20,"maxConcurrentAgentTasks":2,"active":3})).unwrap();
        assert_eq!(response["max_concurrent_agent_tasks"], 2);
        assert_eq!(response["max_concurrent_stand_in_tasks"], 20);
        assert_eq!(response["active_tasks"], 3);
    }

    #[test]
    fn invalid_or_nullable_primary_limit_never_uses_legacy_limit() {
        for bad in [
            json!({}),
            json!({"limit":0}),
            json!({"limit":true}),
            json!({"limit":3,"maxConcurrentTasks":null}),
            json!({"limit":3,"maxConcurrentAgentTasks":21}),
        ] {
            assert!(settings("d", &bad).is_err());
        }
    }
}
