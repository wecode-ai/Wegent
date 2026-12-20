// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Cross-process guard for a single rotating refresh token. The Python
//! connector runtime uses the same fields and conditional writes.

use brz_mysql::{Mysql, MysqlResult};
use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::time::Duration;

use super::super::{connection, service::ConnectorApp};
use super::{
    RefreshDisposition, RefreshError, RefreshOutcome, load_refresh_row,
    load_refresh_row_from_writer,
};

pub(super) enum Claim {
    Acquired(String),
    Pending,
    Expired,
}

pub(super) async fn claim<M: Mysql>(mysql: &M, id: i64, refresh: &str) -> MysqlResult<Claim> {
    let entropy = RandomState::new();
    let owner = format!("{:016x}{:016x}", entropy.hash_one(0), entropy.hash_one(1));
    let acquired = mysql
        .execute(
            "UPDATE kinds SET json = JSON_SET(json, '$.spec.oauthRefreshOwner', ?, \
                '$.spec.oauthRefreshDeadline', UNIX_TIMESTAMP() + 90) \
             WHERE id = ? AND is_active = 1 \
               AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.refreshTokenEncrypted')) = ? \
               AND JSON_EXTRACT(json, '$.spec.oauthRefreshOwner') IS NULL",
            (owner.as_str(), id, refresh),
        )
        .await?;
    if acquired.rows_affected > 0 {
        return Ok(Claim::Acquired(owner));
    }
    // A previous process may have sent the request and died before saving the
    // replacement. Never replay that version after the lease becomes stale.
    let expired = mysql
        .execute(
            "UPDATE kinds SET json = JSON_REMOVE(JSON_SET(json, '$.spec.status', 'expired', \
                '$.spec.refreshTokenEncrypted', CAST('null' AS JSON)), \
                '$.spec.oauthRefreshOwner', '$.spec.oauthRefreshDeadline'), updated_at = NOW() \
             WHERE id = ? AND is_active = 1 \
               AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.refreshTokenEncrypted')) = ? \
               AND CAST(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.oauthRefreshDeadline')) AS UNSIGNED) <= UNIX_TIMESTAMP()",
            (id, refresh),
        )
        .await?;
    Ok(if expired.rows_affected > 0 {
        Claim::Expired
    } else {
        Claim::Pending
    })
}

pub(super) async fn release<M: Mysql>(mysql: &M, id: i64, owner: &str) -> MysqlResult<()> {
    mysql
        .execute(
            "UPDATE kinds SET json = JSON_REMOVE(json, '$.spec.oauthRefreshOwner', \
                '$.spec.oauthRefreshDeadline') WHERE id = ? AND \
                JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.oauthRefreshOwner')) = ?",
            (id, owner),
        )
        .await?;
    Ok(())
}

pub(super) async fn wait_for_refresh<M: Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    user_id: i64,
) -> Result<Option<RefreshOutcome>, RefreshError> {
    for (delay, final_poll) in [(150, false), (300, false), (550, true)] {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        // A peer may commit while the replica is still behind. Check the
        // writer before deciding the shared wait did not produce a new grant.
        let row = if final_poll {
            load_refresh_row_from_writer(mysql, app, user_id).await?
        } else {
            load_refresh_row(mysql, app, user_id).await?
        };
        let current = connection::ConnectorConnection::from_row(&row);
        if connection::response(Some(&current)).status == "connected" {
            return Ok(Some(RefreshOutcome {
                connection: current,
                disposition: RefreshDisposition::Reused,
            }));
        }
        if current.refresh_token_encrypted.is_none() {
            return Err(RefreshError::Unavailable);
        }
    }
    Ok(None)
}

pub(super) fn in_progress() -> RefreshError {
    RefreshError::Provider("connector refresh already in progress".into())
}
