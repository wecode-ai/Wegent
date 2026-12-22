// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Update a unit's global value while preserving records in every table.
use super::{
    DSH_PLUGIN_DATA_KIND, PluginState, bad_request, body_error, internal_error, malformed_document,
    new_document, parse_descriptor, query_missing, require_compatible, resource_sql,
    validate_descriptor, validate_identity,
};
use crate::plugins_installed::sql_text::quote;
use brz_http_server::{Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlService, MysqlTransaction};
use serde_json::Value;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_http_compat::FastApiError;
use wegent_identity::auth::SessionUser;
use wegent_python_compat::py_json::python_dumps;

#[derive(FromMysqlRow)]
struct LockedUnit {
    kinds_id: i64,
    kinds_json: Json<Value>,
}

#[brz_http_server::put("/api/v1/dsh-plugin-storage/units/:unit/global")]
async fn set_global(
    #[inject(state)] state: &PluginState,
    #[auth] user: SessionUser,
    unit: String,
    package: Option<String>,
    body: Value,
) -> Result<Response, FastApiError> {
    let package = package.ok_or_else(|| query_missing("package"))?;
    write_global(&state.mysql, i64::from(user.id), &package, &unit, body).await?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn write_global(
    mysql: &MysqlService,
    user: i64,
    package: &str,
    unit: &str,
    mut body: Value,
) -> Result<(), FastApiError> {
    let descriptor = parse_descriptor(&body)?;
    let Some(value) = body.get_mut("value").map(Value::take) else {
        return Err(body_error("missing", "value", "Field required", &body));
    };
    validate_identity(package, unit)?;
    validate_descriptor(&descriptor)?;
    if !descriptor.has_global {
        return Err(bad_request("Storage unit does not declare a global value"));
    }

    transaction_outcome::run(
        mysql,
        async |tx| {
            let lock = format!("{} FOR UPDATE", resource_sql(user, package, unit));
            let stored: Option<LockedUnit> = tx.fetch_optional(lock, ()).await.map_err(internal_error)?;
            let (id, mut document) = match stored {
                Some(row) => {
                    let doc = row.kinds_json.0;
                    if !doc.is_object() {
                        return Err(malformed_document());
                    }
                    require_compatible(&doc, &descriptor)?;
                    // SQLAlchemy skips an UPDATE when the assigned JSON is unchanged.
                    if doc.get("global") == Some(&value) {
                        return Ok(Completion::Commit(()));
                    }
                    (Some(row.kinds_id), doc)
                }
                None => (None, new_document(&descriptor)),
            };
            document["global"] = value;
            let json = quote(&python_dumps(&document));
            let sql = match id {
                Some(id) => format!(
                    "UPDATE kinds SET json={json}, updated_at=now() WHERE kinds.id = {id}"
                ),
                None => format!(
                    "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
                     VALUES ({user}, '{DSH_PLUGIN_DATA_KIND}', '{unit}', '{package}', {json}, 1, now(), now())"
                ),
            };
            tx.execute(sql, ()).await.map_err(internal_error)?;
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    ).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
    use serde_json::json;

    async fn database(doc: Option<Value>) -> MysqlRows {
        MysqlRows::start_results_with_text_updates(move |sql| {
            if sql.starts_with("UPDATE ") {
                return (vec![], vec![]);
            }
            let row = vec![
                ("kinds_id", Cell::I64(42)),
                (
                    "kinds_json",
                    Cell::Text(doc.as_ref().unwrap_or(&Value::Null).to_string()),
                ),
            ];
            let rows = if doc.is_some() {
                vec![row.clone()]
            } else {
                vec![]
            };
            (row, rows)
        })
        .await
    }

    fn request(value: Value) -> Value {
        json!({"version": 2, "tables": ["items"], "has_global": true, "value": value})
    }

    fn stored() -> Value {
        json!({
            "version":2,
            "table_names":["items"],
            "has_global":true,
            "tables":{"items":{"keep":{"shared":true,"value":"original"}}},
            "global":1,
            "extra":"keep"
        })
    }

    #[tokio::test]
    async fn put_locks_the_latest_owned_unit_and_changes_only_global() {
        assert!(
            crate::registered_routes()
                .contains(&("/api/v1/dsh-plugin-storage/units/:unit/global", 1 << 6))
        );
        let db = database(Some(stored())).await;
        let state = PluginState {
            write_tracker: Default::default(),
            mysql: db.mysql.clone(),
            devices: None,
            builtin_history: Default::default(),
            redis: None,
            socketio_redis: None,
            auth: crate::config::AuthConfig {
                jwt_key: "test".into(),
                legacy_jwt_keys: vec![],
                algorithm: "HS256".into(),
            },
            attachment_http: brz_http::Client::new(),
            entity_resolvers: crate::permissions::EntityResolvers::public(db.mysql.clone()),
            socketio_rpc: None,
        };
        let user = SessionUser(wegent_identity::auth::UserRow {
            id: 7,
            user_name: "owner".into(),
            users_password_hash: String::new(),
            email: None,
            git_info: Json(brz_json::OpaqueJson::from(json!([]))),
            is_active: 1,
            role: "user".into(),
            auth_source: String::new(),
            preferences: String::new(),
            created_at: Default::default(),
            updated_at: Default::default(),
        });
        let value = json!({"text":"O'Reilly ? 中文","flags":[true, null]});
        let response = set_global(
            &state,
            user,
            "prefs".into(),
            Some("@demo/app".into()),
            request(value.clone()),
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        let calls = db.requests();
        let begin = calls.iter().position(|q| q.sql == "BEGIN").unwrap();
        assert_eq!(
            calls[begin + 1].sql,
            format!("{} FOR UPDATE", resource_sql(7, "@demo/app", "prefs"))
        );
        let mut doc = stored();
        doc["global"] = value;
        assert_eq!(
            calls[begin + 2].sql,
            format!(
                "UPDATE kinds SET json={}, updated_at=now() WHERE kinds.id = 42",
                quote(&python_dumps(&doc))
            )
        );
        assert!(calls[begin + 2].sql.contains("O\\'Reilly"));
        assert_eq!(calls[begin + 3].sql, "COMMIT");
    }

    #[tokio::test]
    async fn first_write_creates_declared_tables_even_for_null() {
        let db = database(None).await;
        write_global(&db.mysql, 7, "demo", "prefs", request(Value::Null))
            .await
            .unwrap();
        let calls = db.requests();
        let insert = calls
            .iter()
            .find(|q| q.sql.starts_with("INSERT INTO kinds"))
            .unwrap();
        assert!(
            insert
                .sql
                .contains("VALUES (7, 'DshPluginData', 'prefs', 'demo'")
        );
        assert!(
            insert
                .sql
                .contains(r#"\"tables\": {\"items\": {}}, \"global\": null"#)
        );
        assert!(calls.iter().any(|q| q.sql == "COMMIT"));
    }

    #[tokio::test]
    async fn unchanged_value_commits_without_touching_the_timestamp() {
        let db = database(Some(stored())).await;
        write_global(&db.mysql, 7, "demo", "prefs", request(json!(1)))
            .await
            .unwrap();
        assert_eq!(db.queries().len(), 1);
        assert!(db.requests().iter().any(|q| q.sql == "COMMIT"));
    }

    #[tokio::test]
    async fn malformed_and_incompatible_documents_roll_back() {
        for doc in [
            json!([]),
            json!({"version":3}),
            json!({"version":2,"table_names":[]}),
            json!({"version":2,"table_names":["items"],"has_global":false}),
        ] {
            let db = database(Some(doc)).await;
            let error = write_global(&db.mysql, 7, "demo", "prefs", request(json!(2)))
                .await
                .unwrap_err();
            assert_eq!(error.status(), StatusCode::CONFLICT);
            assert_eq!(db.queries().len(), 1);
            assert!(db.requests().iter().any(|q| q.sql == "ROLLBACK"));
        }
    }

    #[tokio::test]
    async fn rejects_missing_value_or_invalid_identity_before_locking() {
        let db = database(None).await;
        let missing = write_global(
            &db.mysql,
            7,
            "demo",
            "prefs",
            json!({"version":2,"has_global":true}),
        )
        .await
        .unwrap_err();
        assert_eq!(missing.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            missing.body_json()["errors"][0]["loc"],
            json!(["body", "value"])
        );
        for (package, unit, body) in [
            ("demo", "prefs", json!({"version":2,"value":0})),
            (
                "demo",
                "prefs",
                json!({"version":2,"tables":["a","a"],"has_global":true,"value":0}),
            ),
            ("bad'package", "prefs", request(json!(1))),
            ("demo", "not.valid", request(json!(1))),
        ] {
            assert_eq!(
                write_global(&db.mysql, 7, package, unit, body)
                    .await
                    .unwrap_err()
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        assert!(db.queries().is_empty());
    }
}
