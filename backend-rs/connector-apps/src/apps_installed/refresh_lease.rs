// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Cross-process guard for a single rotating refresh token. The Python
//! connector runtime uses the same fields and conditional writes.

use brz_mysql::{Mysql, MysqlError, MysqlResult, MysqlTransaction};
use std::time::Duration;
use wegent_identity::sql_support::quote_sql_literal;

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

// Match the JSON string comparison used by SQLAlchemy, including JSON null.
fn claim_statement(owner: &str, id: i64, refresh: &str) -> String {
    const REFRESH: &str =
        r#"JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"refreshTokenEncrypted\"')"#;
    const OWNER: &str =
        r#"JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"oauthRefreshOwner\"')"#;
    format!(
        "UPDATE kinds SET json=json_set(kinds.json, '$.spec.oauthRefreshOwner', {}, \
         '$.spec.oauthRefreshDeadline', unix_timestamp() + 90), updated_at=kinds.updated_at \
         WHERE kinds.id = {id} AND kinds.is_active = 1 \
         AND CASE {REFRESH} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({REFRESH}) END = {} \
         AND CASE {OWNER} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({OWNER}) END IS NULL",
        quote_sql_literal(owner),
        quote_sql_literal(refresh),
    )
}

pub(super) async fn claim<M: Mysql>(mysql: &M, id: i64, refresh: &str) -> MysqlResult<Claim> {
    let owner = wegent_identity::wework_auth_tokens::uuid4_hex()
        .map_err(|_| MysqlError::InvalidQuery {
            reason: "cannot generate connector refresh owner".into(),
        })?
        .replace('-', "");

    mysql
        .with_transaction(async |tx| claim_in_transaction(tx, id, refresh, owner).await)
        .await
}

async fn claim_in_transaction(
    tx: &mut impl MysqlTransaction,
    id: i64,
    refresh: &str,
    owner: String,
) -> MysqlResult<Claim> {
    let acquired = tx.execute(claim_statement(&owner, id, refresh), ()).await?;
    if acquired.rows_affected > 0 {
        return Ok(Claim::Acquired(owner));
    }
    // A previous process may have sent the request and died before saving the
    // replacement. Never replay that version after the lease becomes stale.
    let expired = tx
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
