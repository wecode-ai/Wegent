// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Serialize account definition changes and account-owned assistant resources.

use brz_mysql::{MysqlError, MysqlResult, MysqlTransaction};

pub const NAMESPACE: &str = "personal-assistant";
pub const ACCOUNT_KIND: &str = "PersonalAssistantSettings";
pub const DEFAULT_NAME: &str = "primary";

pub async fn lock_account_owner(tx: &mut impl MysqlTransaction, user: i64) -> MysqlResult<()> {
    let _: (i64,) = tx
        .fetch_optional(
            "SELECT id FROM users WHERE id=? AND is_active=true FOR UPDATE",
            (user,),
        )
        .await?
        .ok_or(MysqlError::RowNotFound)?;
    Ok(())
}

/// Call under the owner lock before enabling a personal endpoint. Local roles
/// can exist before account initialization, so only explicit retirements block.
pub async fn role_is_retired(
    tx: &mut impl MysqlTransaction,
    user: i64,
    role: &str,
) -> MysqlResult<bool> {
    let found: Option<(i64,)> = tx.fetch_optional(
        "SELECT 1 FROM kinds WHERE user_id=? AND namespace=? AND kind=? AND name=? AND is_active=true AND JSON_CONTAINS(json, JSON_QUOTE(?), '$.spec.retiredRoleIds')",
        (user, NAMESPACE, ACCOUNT_KIND, DEFAULT_NAME, role),
    ).await?;
    Ok(found.is_some())
}
