// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Publish alias changes only after the registration transaction commits.

use super::{
    DEVICE_BY_ID_QUERY, DeviceKindRow, DeviceType, RegisterPayload, pre_transaction_rejection,
    rejection_message, spec_string, upsert_registration,
};
use brz_mysql::{MysqlService, MysqlTransaction};

/// The reported ID is only a reconnect hint. Do not expose an occupied ID
/// as a logical alias of a different installation.
pub(super) fn matches_report(row: &DeviceKindRow, payload: &RegisterPayload) -> bool {
    spec_string(&row.json, "deviceId") == Some(payload.device_id.as_str())
        || (payload.device_type == DeviceType::Cloud
            && spec_string(&row.json, "deviceId") == Some(row.name.as_str())
            && spec_string(&row.json, "reportedDeviceId") == Some(payload.device_id.as_str()))
}

/// Only the owner-locked, self-registration path allocates derived names.
/// Managed providers keep their provisioned runtime ID and bootstrap checks.
pub(super) fn set_derived_route(
    spec: &mut serde_json::Map<String, serde_json::Value>,
    payload: &RegisterPayload,
    name: &str,
) -> bool {
    if payload.device_type != DeviceType::Cloud
        || name == payload.device_id
        || spec.get("deviceId").and_then(serde_json::Value::as_str) != Some(&payload.device_id)
    {
        return false;
    }
    let reported = spec
        .insert("deviceId".into(), name.into())
        .expect("checked deviceId");
    spec.insert("reportedDeviceId".into(), reported);
    true
}

/// Upserts a self-registered device CRD under the owner lock.
pub async fn upsert_device(
    mysql: &MysqlService,
    redis: Option<&brz_redis::RedisService>,
    user_id: i64,
    payload: &RegisterPayload,
    runtime_transfer_host: Option<&str>,
    client_ip: Option<&str>,
) -> Result<DeviceKindRow, String> {
    if let Some(rejected) = pre_transaction_rejection(payload) {
        return Err(rejected);
    }
    // A rejected registration raises in the source, so `_db_session` rolls the
    // transaction back. Surface the rejection through the transaction's error
    // path for the same observable end state instead of committing nothing.
    let outcome = mysql
        .with_transaction(async |transaction| {
            let (id, changed) = upsert_registration(
                &mut *transaction,
                user_id,
                payload,
                runtime_transfer_host,
                client_ip,
            )
            .await?;
            let row = transaction
                .fetch_one(DEVICE_BY_ID_QUERY, (id, user_id))
                .await?;
            Ok((row, changed))
        })
        .await;
    let (row, aliases_changed) = match outcome {
        Ok(registration) => registration,
        Err(error) => return Err(rejection_message(error)),
    };
    if aliases_changed && let Some(redis) = redis {
        wegent_devices::device_identity_lock::invalidate_aliases(redis, user_id).await;
    }
    Ok(row)
}
