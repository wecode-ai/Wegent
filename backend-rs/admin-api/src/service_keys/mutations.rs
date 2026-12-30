// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Service-key mutations use a type-restricted lookup in the write transaction.
use super::{
    AdminState, AdminUser, FastApiError, KEY_COLUMNS, KEY_TYPE_SERVICE, Response, ServiceKeyItem,
    ServiceKeyRow, StatusCode, personal_key, refreshed_item, users_projection,
};
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

fn lookup_filter(id: i64) -> String {
    format!("WHERE api_keys.id = {id} AND api_keys.key_type = '{KEY_TYPE_SERVICE}' LIMIT 1")
}

fn missing_key() -> FastApiError {
    FastApiError::not_found("Service key not found")
}

#[brz_http_server::post("/api/admin/service-keys/:key_id/toggle-status")]
async fn toggle_service_key_status(
    #[inject(state)] state: &AdminState,
    #[auth] _admin: AdminUser,
    key_id: i64,
) -> Result<ServiceKeyItem, FastApiError> {
    let (row, creator) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let sql = format!(
                "SELECT {KEY_COLUMNS}, {} FROM api_keys \
                 LEFT OUTER JOIN users ON api_keys.user_id = users.id {}",
                users_projection(),
                lookup_filter(key_id),
            );
            let row: ServiceKeyRow = tx
                .fetch_optional(sql, ())
                .await
                .map_err(|_| FastApiError::unhandled())?
                .ok_or_else(missing_key)?;
            let active = i8::from(row.is_active == 0);
            let update = format!(
                "UPDATE api_keys SET is_active={active}, updated_at=now() WHERE api_keys.id = {}",
                row.id,
            );
            tx.execute(update, ())
                .await
                .map_err(|_| FastApiError::unhandled())?;
            let creator = row.creator_name.map(|_| row.owner_id);
            let id = row.id;
            let saved = tx
                .fetch_one(
                    format!("{} WHERE api_keys.id = {id}", personal_key::REFRESH_SELECT),
                    (),
                )
                .await
                .map_err(|_| FastApiError::unhandled())?;
            Ok(Completion::Commit((saved, creator)))
        },
        FastApiError::unhandled,
    )
    .await?;
    refreshed_item(state, row, creator).await
}

#[derive(FromMysqlRow)]
struct KeyIdentity {
    api_keys_id: i32,
}

#[brz_http_server::delete("/api/admin/service-keys/:key_id")]
async fn delete_service_key(
    #[inject(state)] state: &AdminState,
    #[auth] _admin: AdminUser,
    key_id: i64,
) -> Result<Response, FastApiError> {
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let sql = format!(
                "SELECT {KEY_COLUMNS} FROM api_keys {}",
                lookup_filter(key_id)
            );
            let row: KeyIdentity = tx
                .fetch_optional(sql, ())
                .await
                .map_err(|_| FastApiError::unhandled())?
                .ok_or_else(missing_key)?;
            tx.execute(
                format!(
                    "DELETE FROM api_keys WHERE api_keys.id = {}",
                    row.api_keys_id
                ),
                (),
            )
            .await
            .map_err(|_| FastApiError::unhandled())?;
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value::*};

    fn state(db: &MysqlRows) -> AdminState {
        AdminState {
            mysql: db.mysql.clone(),
        }
    }

    fn statements(db: &MysqlRows) -> Vec<String> {
        db.requests()
            .into_iter()
            .map(|q| q.sql)
            .filter(|s| !s.starts_with("SET ") && s != "BEGIN")
            .collect()
    }

    #[test]
    fn both_mutations_are_registered() {
        let routes = crate::registered_routes();
        assert!(routes.contains(&("/api/admin/service-keys/:key_id/toggle-status", 1 << 5)));
        assert!(routes.contains(&("/api/admin/service-keys/:key_id", 1)));
    }

    #[tokio::test]
    async fn toggles_and_reads_key_before_commit_then_loads_only_a_joined_creator() {
        for initial in [0, 1] {
            let db = MysqlRows::start(move |sql| {
                if sql.contains("LEFT OUTER JOIN users") {
                    return vec![
                        ("api_keys_id", I32(42)),
                        ("api_keys_user_id", I32(18)),
                        ("api_keys_name", Text("before".into())),
                        ("api_keys_key_prefix", Text("prefix".into())),
                        ("api_keys_description", Null),
                        ("api_keys_expires_at", DateTime),
                        ("api_keys_last_used_at", DateTime),
                        ("api_keys_created_at", DateTime),
                        ("api_keys_is_active", I8(initial)),
                        (
                            "users_user_name",
                            if initial == 1 {
                                Text("old".into())
                            } else {
                                Null
                            },
                        ),
                    ];
                }
                if sql.contains("FROM users") {
                    return vec![("users_user_name", Text("renamed".into()))];
                }
                vec![
                    ("id", I32(42)),
                    ("name", Text("after".into())),
                    ("key_prefix", Text("prefix".into())),
                    ("description", Null),
                    ("expires_at", DateTime),
                    ("last_used_at", DateTime),
                    ("created_at", DateTime),
                    ("is_active", I8(1 - initial)),
                ]
            })
            .await;
            let item = toggle_service_key_status(&state(&db), crate::admin(), 42)
                .await
                .unwrap();
            let body = serde_json::to_value(&item).unwrap();
            assert_eq!(
                body,
                serde_json::json!({
                    "id":42,"name":"after","key_prefix":"prefix","description":null,
                    "expires_at":"2026-10-23T00:00:00","last_used_at":"2026-10-23T00:00:00",
                    "created_at":"2026-10-23T00:00:00","is_active":initial==0,
                    "created_by":(initial==1).then_some("renamed")
                })
            );
            let sql = statements(&db);
            assert!(sql[0].ends_with("LEFT OUTER JOIN users ON api_keys.user_id = users.id WHERE api_keys.id = 42 AND api_keys.key_type = 'service' LIMIT 1"));
            assert_eq!(
                sql[1],
                format!(
                    "UPDATE api_keys SET is_active={}, updated_at=now() WHERE api_keys.id = 42",
                    1 - initial
                )
            );
            assert!(sql[2].starts_with("SELECT api_keys.id, api_keys.user_id,"));
            assert!(sql[2].ends_with("FROM api_keys WHERE api_keys.id = 42"));
            assert_eq!(sql[3], "COMMIT");
            assert_eq!(sql.len(), if initial == 1 { 5 } else { 4 });
            if initial == 1 {
                assert!(sql[4].ends_with("FROM users WHERE users.id = 18"));
            }
        }
    }

    #[tokio::test]
    async fn hard_delete_commits_once_without_loading_the_creator() {
        let db = MysqlRows::start(|_| vec![("api_keys_id", I32(42))]).await;
        let response = delete_service_key(&state(&db), crate::admin(), 42)
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert!(matches!(
            response.body(),
            brz_http_server::ResponseBody::Empty
        ));
        let sql = statements(&db);
        assert!(sql[0].ends_with(
            "FROM api_keys WHERE api_keys.id = 42 AND api_keys.key_type = 'service' LIMIT 1"
        ));
        assert_eq!(
            &sql[1..],
            ["DELETE FROM api_keys WHERE api_keys.id = 42", "COMMIT"]
        );
    }

    #[tokio::test]
    async fn absent_or_non_service_keys_rollback_without_any_mutation() {
        let db = MysqlRows::start_results(|_| (vec![("api_keys_id", I32(0))], vec![])).await;
        let state = state(&db);
        let toggle = toggle_service_key_status(&state, crate::admin(), 36)
            .await
            .unwrap_err();
        let delete = delete_service_key(&state, crate::admin(), 36)
            .await
            .err()
            .unwrap();
        for err in [toggle, delete] {
            assert_eq!(err.status(), StatusCode::NOT_FOUND);
            assert_eq!(err.validation_detail(), r#""Service key not found""#);
        }
        let sql = statements(&db);
        assert_eq!(sql.len(), 4);
        for pair in sql.as_chunks::<2>().0 {
            assert!(
                pair[0]
                    .ends_with("WHERE api_keys.id = 36 AND api_keys.key_type = 'service' LIMIT 1")
            );
            assert_eq!(pair[1], "ROLLBACK");
        }
    }
}
