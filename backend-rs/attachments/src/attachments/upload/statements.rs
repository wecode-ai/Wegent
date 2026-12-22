// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Upload metadata writes. Keep native parameters for production and the
//! driver's text representation for replay. Binary data never goes here.
use brz_mysql::{MysqlExecution, MysqlResult, MysqlTransaction};
use wegent_backend_persistence::sql_support::StatementArg;

use super::store::INSERT_CONTEXT_QUERY;

pub(super) async fn write(
    tx: &mut impl MysqlTransaction,
    template: &str,
    args: Vec<StatementArg>,
) -> MysqlResult<MysqlExecution> {
    tx.execute(template, args).await
}

pub(super) async fn insert(
    tx: &mut impl MysqlTransaction,
    subtask: i64,
    user: i64,
    name: &str,
    data: &str,
) -> MysqlResult<MysqlExecution> {
    tx.execute(INSERT_CONTEXT_QUERY, (subtask, user, name, data))
        .await
}

/// `generate_storage_key`: `attachments/{uuid12}_{ts}_{user_id}_{id}`.
fn storage_id() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::getrandom(&mut bytes).is_ok() {
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()[..12]
            .to_string()
    } else {
        String::new()
    }
}

pub(super) fn generate_storage_key(attachment_id: i64, user_id: i64) -> String {
    let unique_id = storage_id();
    let timestamp = chrono::Utc::now().format("%Y%m%d%H%M%S");
    format!("attachments/{unique_id}_{timestamp}_{user_id}_{attachment_id}")
}
