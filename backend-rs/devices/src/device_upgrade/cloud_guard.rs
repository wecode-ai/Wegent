// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A cloud upgrade restarts all devices sharing the sandbox.
use super::{DeviceKindRow, DevicesState, FastApiError, KINDS_DEVICE_QUERY, unhandled};
use crate::{device_identity::device_connection_route_id, device_online_state::online_key};
use brz_http_server::StatusCode;
use brz_redis::Redis as _;
use serde_json::Value;
use std::collections::BTreeMap;
use wegent_python_compat::json_compat::python_truthy;

#[async_trait::async_trait]
pub trait CapacityProbe: Send + Sync {
    async fn capacity(&self, state: &DevicesState, owner: i64, route: &str) -> Option<Value>;
}

fn busy() -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_REQUEST,
        "Cloud device has running tasks. Use force_stop_tasks=true to proceed.",
    )
}

fn cached_work(info: &Value) -> bool {
    python_truthy(&info["running_task_ids"])
        || crate::capacity::active_capacity(&info["runtime_capacity"]) > 0
}

fn active(result: Option<Value>) -> Result<bool, FastApiError> {
    result
        .and_then(|v| v["active"].as_u64())
        .map(|n| n > 0)
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::SERVICE_UNAVAILABLE,
                "Could not check cloud device running tasks",
            )
        })
}

pub(super) async fn guard(
    state: &DevicesState,
    owner: i64,
    device: &DeviceKindRow,
) -> Result<(), FastApiError> {
    let mut routes = BTreeMap::new();
    let mut add = |d: &DeviceKindRow| {
        let route = device_connection_route_id(d);
        routes.insert(online_key(owner, &route), route);
    };
    add(device);
    if let Some(sandbox) = device.json["spec"]["cloudConfig"]["sandboxId"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        let sql = format!(
            "{KINDS_DEVICE_QUERY} AND JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.deviceType')) = 'cloud' AND JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.cloudConfig.sandboxId')) = ?"
        );
        let siblings: Vec<DeviceKindRow> = state
            .mysql
            .fetch_all(sql, (owner, sandbox))
            .await
            .map_err(|_| unhandled())?;
        for sibling in &siblings {
            add(sibling);
        }
    }
    let keys = routes.keys().cloned().collect::<Vec<_>>();
    let values = state
        .redis
        .as_ref()
        .ok_or_else(unhandled)?
        .mget::<_, brz_redis::RedisBytes>(keys)
        .await
        .map_err(|_| unhandled())?;
    if values.len() != routes.len() {
        return Err(unhandled());
    }
    let mut native = Vec::new();
    for (route, value) in routes.values().zip(values) {
        let Some(value) = value else { continue };
        let info: Value = serde_json::from_slice(value.as_ref()).map_err(|_| unhandled())?;
        if cached_work(&info) {
            return Err(busy());
        }
        if python_truthy(&info["runtime_features"]["runtimeTaskCreate"]) {
            native.push(route);
        }
    }
    let mut probes = tokio::task::JoinSet::new();
    for route in native {
        let state = state.clone();
        let route = route.clone();
        probes.spawn(async move { state.capacity_probe.capacity(&state, owner, &route).await });
    }
    let mut running = false;
    while let Some(result) = probes.join_next().await {
        running |= active(result.ok().flatten())?;
    }
    if running {
        return Err(busy());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn cloud_restart_checks_heartbeat_and_validated_slots() {
        assert!(cached_work(&json!({"running_task_ids":[7]})));
        assert!(cached_work(
            &json!({"runtime_capacity":{"active":1,"limit":2,"active_task_ids":["a"]}})
        ));
        assert!(!cached_work(
            &json!({"runtime_capacity":{"active":2,"limit":2,"active_task_ids":["a","a"]}})
        ));
        assert_eq!(busy().status(), StatusCode::BAD_REQUEST);
    }
    #[test]
    fn native_work_check_fails_closed() {
        for result in [
            None,
            Some(json!({})),
            Some(json!({"active":false})),
            Some(json!({"active":-1})),
        ] {
            assert_eq!(
                active(result).unwrap_err().status(),
                StatusCode::SERVICE_UNAVAILABLE
            );
        }
        assert!(!active(Some(json!({"active":0}))).unwrap());
        assert!(active(Some(json!({"active":1}))).unwrap());
    }
}
