// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{DeviceType, DevicesState, FastApiError, list_all_devices};

#[derive(serde::Serialize)]
struct Device {
    device_id: String,
    name: String,
    status: String,
    device_type: DeviceType,
    is_default: bool,
}

#[derive(serde::Serialize)]
struct Devices {
    object: &'static str,
    data: Vec<Device>,
}

#[brz_http_server::get("/api/v1/devices", access = public)]
async fn wework_devices(
    #[inject(state)] state: &DevicesState,
    #[header("x-api-key")] key: Option<&str>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("x-request-id")] request_id: Option<&str>,
) -> Result<Devices, FastApiError> {
    let user =
        wegent_identity::flexible_auth::wework_api_user(&state.mysql, key, authorization).await?;
    let data = list_all_devices(state, user.id, request_id)
        .await?
        .into_iter()
        .map(|item| Device {
            device_id: item.device_id,
            name: item.name,
            status: item.status,
            device_type: item.device_type,
            is_default: item.is_default,
        })
        .collect();
    Ok(Devices {
        object: "list",
        data,
    })
}

#[test]
fn personal_device_catalog_registers_get() {
    assert!(crate::registered_routes().contains(&("/api/v1/devices", 1 << 1)));
}
