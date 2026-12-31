// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `_execution_runtime_event_sync` (`device_namespace.py:1011`): project one
//! `/local-executor` Responses event onto the matching robot execution.
//!
//! The Source runs this in a worker thread with its own request-scoped session
//! and swallows every failure, so a write-back never fails the socket event.

use brz_mysql::{MysqlResult, MysqlService, MysqlTransaction};

use super::{
    RuntimeIdentity, execution_event::accept_runtime_event, execution_for_runtime,
    non_binding_runtime_event, owned_identity_ids,
};
use crate::ProjectionActivities;

pub async fn write_back_execution_event(
    mysql: &MysqlService,
    activities: &impl ProjectionActivities<brz_mysql::MysqlTransactionService>,
    user_id: i64,
    device_id: &str,
    identity: &RuntimeIdentity<'_>,
) -> MysqlResult<Option<super::lifecycle::Effects>> {
    if identity.is_private_discussion() {
        return Ok(None);
    }
    let device_id = device_id.to_owned();
    let result = mysql
        .with_transaction_options(identity.transaction_options(), async |transaction| {
            write_back_in_transaction(transaction, activities, user_id, &device_id, identity).await
        })
        .await;
    match result {
        Ok(effects) => Ok(effects),
        Err(error) => {
            tracing::warn!(
                %error,
                user_id,
                device_id,
                event = identity.event_name,
                task = identity.runtime_task_id,
                "execution runtime event write-back failed"
            );
            Err(error)
        }
    }
}

/// The statement sequence `_execution_runtime_event_sync` issues.
async fn write_back_in_transaction<T: MysqlTransaction>(
    transaction: &mut T,
    activities: &impl ProjectionActivities<T>,
    user_id: i64,
    device_id: &str,
    identity: &RuntimeIdentity<'_>,
) -> MysqlResult<Option<super::lifecycle::Effects>> {
    if non_binding_runtime_event(identity.event_name) {
        return Ok(None);
    }
    let ids = owned_identity_ids(transaction, user_id, device_id).await?;
    if ids.is_empty() {
        return Ok(None);
    }
    let Some(row) = execution_for_runtime(
        transaction,
        &ids,
        &identity.runtime_task_id,
        Some(user_id),
        false,
    )
    .await?
    else {
        return Ok(None);
    };
    let version = super::lifecycle::before_event(transaction, Some(&row), identity).await?;
    let mut messages = Vec::new();
    let identity = &identity.for_issue();
    let matched =
        accept_runtime_event(transaction, activities, &row, identity, &mut messages, None).await?;
    super::lifecycle_effects(transaction, matched, version, identity, messages)
        .await
        .map(Some)
}
