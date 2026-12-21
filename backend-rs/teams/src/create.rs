// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Shared inserts and flush-time cache invalidation for newly created kinds.
use crate::sql_support::quote_sql_literal as quote;
use crate::{TeamsState, http_compat::FastApiError};
use brz_http_server::{Response, StatusCode};
use brz_mysql::MysqlTransaction;
use brz_redis::Redis;
use serde_json::Value;
use wegent_python_compat::py_json::python_dumps;
use wegent_resource_store::owned_kind::{KIND_COLUMNS, OwnedKindRow};

pub(crate) fn created(value: impl serde::Serialize) -> Result<Response, FastApiError> {
    let body = serde_json::to_vec(&value).map_err(|_| FastApiError::internal())?;
    Ok(Response::owned_bytes(StatusCode::CREATED, body).content_type("application/json"))
}

pub(crate) async fn exists(
    state: &TeamsState,
    kind: &str,
    user: i64,
    name: &str,
    namespace: &str,
) -> Result<bool, FastApiError> {
    let owner = if namespace == "default" {
        format!(" AND kinds.user_id = {user}")
    } else {
        String::new()
    };
    let query = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = ? AND kinds.name = ? \
         AND kinds.namespace = ? AND kinds.is_active = true{owner} LIMIT 1"
    );
    let row: Option<OwnedKindRow> = state
        .mysql
        .fetch_optional(query, (kind, name, namespace))
        .await
        .map_err(db)?;
    Ok(row.is_some())
}

fn db(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error,"kind creation failed");
    FastApiError::unhandled()
}

pub(crate) struct NewKind<'a> {
    pub kind: &'static str,
    pub name: &'a str,
    pub document: Value,
}

pub(crate) fn keys(kind: &str, id: i64, owner: i64, scope: &str, name: &str) -> Vec<String> {
    let mut keys = vec![
        format!("kind:v2:data:{kind}:{id}"),
        format!("kind:v2:idx:personal:{kind}:{owner}:{scope}:{name}"),
    ];
    if owner == 0 {
        keys.push(format!("kind:v2:idx:public:{kind}:{scope}:{name}"));
    }
    if scope != "default" {
        keys.push(format!("kind:v2:idx:group:{kind}:{scope}:{name}"));
    }
    keys
}

/// All rows are flushed before the first invalidation. MySQL assigns the ids
/// and timestamps. Creation responses are loaded after the commit.
pub(crate) async fn insert<const N: usize>(
    state: &TeamsState,
    owner: i64,
    scope: &str,
    rows: [NewKind<'_>; N],
) -> Result<[i64; N], FastApiError> {
    state
        .mysql
        .with_transaction(async |tx| {
            let ids = flush(state, tx, owner, scope, &rows).await?;
            let ids = std::array::from_fn(|i| ids[i]);
            Ok(ids)
        })
        .await
        .map_err(db)
}

pub(crate) async fn flush(
    state: &TeamsState,
    tx: &mut impl MysqlTransaction,
    owner: i64,
    scope: &str,
    rows: &[NewKind<'_>],
) -> brz_mysql::MysqlResult<Vec<i64>> {
    let mut ids = vec![0; rows.len()];
    for (id, row) in ids.iter_mut().zip(rows) {
        let sql = format!(
            "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES ({owner}, {}, {}, {}, {}, 1, now(), now())",
            quote(row.kind),
            quote(row.name),
            quote(scope),
            quote(&python_dumps(&row.document))
        );
        let result = tx.execute(sql, ()).await?;
        *id = result.last_insert_id as i64;
    }
    if let Some(redis) = &state.redis {
        for (id, row) in ids.iter().zip(rows) {
            if let Err(error) = redis
                .del_many(keys(row.kind, *id, owner, scope, row.name))
                .await
            {
                tracing::warn!(%error,"kind cache invalidation failed");
            }
        }
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn create_invalidates_only_the_new_identity() {
        assert_eq!(
            keys("Bot", 2, 3, "default", "helper"),
            [
                "kind:v2:data:Bot:2",
                "kind:v2:idx:personal:Bot:3:default:helper"
            ]
        );
        assert_eq!(
            keys("Team", 4, 3, "dev", "team").last().unwrap(),
            "kind:v2:idx:group:Team:dev:team"
        );
    }
}

#[cfg(test)]
#[test]
fn both_collections_accept_post_and_return_created() {
    for expected in ["/api/bots", "/api/teams"] {
        assert_eq!(
            crate::registered_routes()
                .iter()
                .filter(|(path, mask)| *path == expected && mask & (1 << 5) != 0)
                .count(),
            1
        );
    }
    assert_eq!(
        created(serde_json::json!({"id":123})).unwrap().status(),
        StatusCode::CREATED
    );
}
