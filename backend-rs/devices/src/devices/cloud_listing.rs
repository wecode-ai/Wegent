// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(serde::Deserialize)]
struct CloudRoute {
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
}

/// The registration name remains the durable identity. Heartbeats can use a different key.
fn connection_route(spec: &DeviceSpecInput, name: &str) -> String {
    spec.device_id
        .clone()
        .filter(|id| !id.is_empty())
        .or_else(|| {
            spec.cloud_config
                .as_ref()?
                .project::<CloudRoute>()?
                .device_id
                .filter(|id| !id.is_empty())
        })
        .unwrap_or_else(|| name.to_owned())
}

/// Cloud listing (`application CloudDeviceProvider.list_devices`).
///
/// Per device: `GET` online info, `GET` online info again inside
/// `get_slot_usage` followed by the routed running-task read, then
/// `GET executor:latest_version`. Slot usage is derived from the second
/// online payload: `used` is the number of running task IDs and `max` is
/// always 0 (`cloud device slot limit`).
pub(super) async fn list_cloud_devices(
    state: &DevicesState,
    user_id: i64,
    kinds: &[DeviceKindRow],
    request_id: Option<&str>,
    include_offline: bool,
) -> Result<Vec<DeviceItem>, FastApiError> {
    let cloud: Vec<&DeviceKindRow> = kinds
        .iter()
        .filter(|row| DeviceType::from_spec(&spec(row)) == DeviceType::Cloud)
        .collect();
    let mut result = Vec::new();
    for row in cloud {
        let spec = spec(row);
        let device_id = row.name.clone();
        let route = connection_route(&spec, &device_id);
        let online = get_online_info(state, user_id, &route).await;
        if !include_offline && online.is_none() {
            continue;
        }
        let online_state = online.as_ref().and_then(|info| info.value.as_ref());
        // get_slot_usage re-reads the online payload from Redis, then loads
        // the reported running tasks from the routed task table.
        let slot_online = get_online_info(state, user_id, &route).await;
        let slot_used = slot_online.as_ref().map_or(0, online_running_count);
        let running_tasks = match slot_online.as_ref() {
            Some(info) => {
                list_running_tasks(&*state.task_store, user_id, online_running_task_ids(info))
                    .await
                    .map_err(running_tasks_error)?
            }
            None => Vec::new(),
        };
        let executor_version = online_state
            .as_ref()
            .and_then(|info| info.executor_version.clone());
        let published_version = state
            .executor_version
            .latest_published_version(request_id)
            .await;
        let cloud_upgrade_reminder = executor_version
            .as_deref()
            .zip(published_version.as_deref())
            .and_then(|(current, published)| {
                state
                    .executor_version
                    .cloud_upgrade_threshold
                    .reminder(current, published)
            });
        let latest_version =
            published_version.or_else(|| Some(EXECUTOR_LATEST_VERSION_DEFAULT.to_string()));
        let update_available =
            is_update_available(executor_version.as_deref(), latest_version.as_deref());
        let status = online_status(online.as_ref());
        result.push(DeviceItem {
            reported_ids: [
                spec.device_id.clone(),
                super::opaque_json_string(spec.app_device_id.as_ref()),
            ],
            id: row.id,
            execution_target_id: None,
            device_id,
            name: spec
                .display_name
                .clone()
                .unwrap_or_else(|| row.name.clone()),
            status,
            is_default: spec.is_default.unwrap_or(false),
            last_seen_at: last_seen_at(row.json.0.value.as_ref(), online_state),
            last_heartbeat: online_state
                .as_ref()
                .and_then(|info| info.last_heartbeat.as_ref().map(OpaqueJson::to_raw_value)),
            device_type: DeviceType::Cloud,
            connection_mode: "websocket".to_string(),
            capabilities: spec.capabilities.as_ref().map(OpaqueJson::to_raw_value),
            slot_used,
            slot_max: 0,
            running_tasks,
            executor_version,
            latest_version,
            update_available,
            cloud_upgrade_reminder,
            socket_device_id: Some(route),
            runtime_features: state
                .cloud_runtime_features
                .project(&spec, online_state)
                .or_else(|| online_state.and_then(project_runtime_features)),
            cloud_config: spec.cloud_config.as_ref().map(OpaqueJson::to_raw_value),
            remote_config: None,
            client_ip: spec.client_ip.as_ref().map(OpaqueJson::to_raw_value),
            runtime_transfer_host: spec
                .runtime_transfer_host
                .as_ref()
                .map(OpaqueJson::to_raw_value),
            runtime_instance_id: spec
                .runtime_instance_id
                .as_ref()
                .map(OpaqueJson::to_raw_value),
            app_device_id: spec.app_device_id.as_ref().map(OpaqueJson::to_raw_value),
            bind_shell: spec
                .bind_shell
                .clone()
                .unwrap_or_else(|| "claudecode".to_string()),
        });
    }
    Ok(result)
}

#[test]
fn cloud_heartbeat_prefers_registration_then_cloud_config_then_name() {
    for (direct, nested, expected) in [
        ("runtime", "alias", "runtime"),
        ("", "alias", "alias"),
        ("", "", "record"),
    ] {
        let spec: DeviceSpecInput = serde_json::from_str(
            &serde_json::json!({
                "deviceId": direct, "cloudConfig": {"deviceId": nested}
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(connection_route(&spec, "record"), expected);
    }
}
