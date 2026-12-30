// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Publish alias changes only after the registration transaction commits.

use super::{
    DEVICE_BY_ID_QUERY, DeviceKindRow, RegisterPayload, pre_transaction_rejection,
    rejection_message, upsert_registration,
};
use brz_mysql::{MysqlService, MysqlTransaction};

/// Upserts a non-cloud device CRD (`upsert_device_crd` update/create branch).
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
