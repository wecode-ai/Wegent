// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Administrator-only service key inventory, creation and lifecycle operations.
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};
use serde::Serialize;

use crate::{AdminState, Listing, pydantic_datetime};
use brz_http_server::{Response, StatusCode};
use wegent_identity::{personal_key, user_reader::users_projection};

mod inventories;
mod mutations;
use wegent_http_compat::FastApiError;
use wegent_identity::auth::AdminUser;

/// `app.models.api_key.KEY_TYPE_SERVICE`: the only `key_type` this listing
/// returns.
const KEY_TYPE_SERVICE: &str = "service";

/// GET /api/admin/service-keys: the admin service-key listing.
#[brz_http_server::get("/api/admin/service-keys")]
async fn list_service_keys(
    #[inject(state)] state: &AdminState,
    #[auth] _admin: AdminUser,
) -> Result<ServiceKeyListResponse, FastApiError> {
    service_keys_list(state).await
}

/// Handler body for `GET /api/admin/service-keys`.
async fn service_keys_list(state: &AdminState) -> Result<ServiceKeyListResponse, FastApiError> {
    let rows = fetch_service_keys(&state.mysql).await.map_err(|error| {
        tracing::error!(%error, "admin service-keys database dependency failure");
        FastApiError::internal()
    })?;
    let items: Vec<ServiceKeyItem> = rows.iter().map(service_key_item).collect();
    let total = items.len() as i64;
    Ok(ServiceKeyListResponse { items, total })
}

/// `db.query(APIKey, User).outerjoin(User, APIKey.user_id == User.id)
/// .filter(APIKey.key_type == KEY_TYPE_SERVICE)
/// .order_by(APIKey.created_at.desc()).all()`: every mapped column of both
/// entities, aliased `<table>_<column>` like SQLAlchemy's labeled rendering.
/// Only the projected columns are decoded; the remaining selected columns keep
/// the statement identical to the recorded exchange.
const KEY_COLUMNS: &str = "api_keys.id AS api_keys_id, \
     api_keys.user_id AS api_keys_user_id, api_keys.key_hash AS api_keys_key_hash, \
     api_keys.key_prefix AS api_keys_key_prefix, api_keys.name AS api_keys_name, \
     api_keys.key_type AS api_keys_key_type, api_keys.description AS api_keys_description, \
     api_keys.expires_at AS api_keys_expires_at, api_keys.last_used_at AS api_keys_last_used_at, \
     api_keys.is_active AS api_keys_is_active, api_keys.created_at AS api_keys_created_at, \
     api_keys.updated_at AS api_keys_updated_at";

fn inventory_query() -> String {
    format!(
        "SELECT {KEY_COLUMNS}, {} FROM api_keys LEFT OUTER JOIN users ON api_keys.user_id = users.id WHERE api_keys.key_type = ? ORDER BY api_keys.created_at DESC",
        users_projection()
    )
}

/// One joined `(api_keys, users)` row, projected to the columns the response
/// reads. The `users_*` columns are nullable because the join is a LEFT OUTER
/// JOIN.
#[derive(Debug, FromMysqlRow)]
struct ServiceKeyRow {
    #[mysql(rename = "api_keys_id")]
    id: i32,
    #[mysql(rename = "api_keys_user_id")]
    owner_id: i32,
    #[mysql(rename = "api_keys_name")]
    name: String,
    #[mysql(rename = "api_keys_key_prefix")]
    key_prefix: String,
    #[mysql(rename = "api_keys_description")]
    description: Option<String>,
    #[mysql(rename = "api_keys_expires_at")]
    expires_at: chrono::NaiveDateTime,
    #[mysql(rename = "api_keys_last_used_at")]
    last_used_at: chrono::NaiveDateTime,
    #[mysql(rename = "api_keys_created_at")]
    created_at: chrono::NaiveDateTime,
    #[mysql(rename = "api_keys_is_active")]
    is_active: i8,
    #[mysql(rename = "users_user_name")]
    creator_name: Option<String>,
}

/// `ServiceKeyResponse` (`app.schemas.api_key`): field order follows the
/// pydantic model declaration.
#[derive(Debug, Serialize)]
pub struct ServiceKeyItem {
    pub id: i32,
    pub name: String,
    pub key_prefix: String,
    pub description: Option<String>,
    pub expires_at: String,
    pub last_used_at: String,
    pub created_at: String,
    pub is_active: bool,
    pub created_by: Option<String>,
}

/// `ServiceKeyListResponse` (`app.schemas.api_key`): `items` precedes `total`.
#[derive(Debug, Serialize)]
pub struct ServiceKeyListResponse {
    pub items: Vec<ServiceKeyItem>,
    pub total: i64,
}

/// Project one joined row into the response item, mirroring the source loop
/// (`created_by=creator.user_name if creator else None`).
fn service_key_item(row: &ServiceKeyRow) -> ServiceKeyItem {
    ServiceKeyItem {
        id: row.id,
        name: row.name.clone(),
        key_prefix: row.key_prefix.clone(),
        description: row.description.clone(),
        expires_at: pydantic_datetime(row.expires_at),
        last_used_at: pydantic_datetime(row.last_used_at),
        created_at: pydantic_datetime(row.created_at),
        is_active: row.is_active != 0,
        created_by: row.creator_name.clone(),
    }
}

/// Run the service-key listing query.
async fn fetch_service_keys<M>(mysql: &M) -> MysqlResult<Vec<ServiceKeyRow>>
where
    M: Mysql,
{
    mysql
        .fetch_all(inventory_query(), (KEY_TYPE_SERVICE,))
        .await
}

#[derive(Serialize)]
struct CreatedServiceKey {
    #[serde(flatten)]
    item: ServiceKeyItem,
    key: String,
}

#[derive(FromMysqlRow)]
struct Creator {
    users_user_name: String,
}

#[brz_http_server::post("/api/admin/service-keys")]
async fn create_service_key(
    #[inject(state)] state: &AdminState,
    #[auth] admin: AdminUser,
    body: serde_json::Value,
) -> Result<Response, FastApiError> {
    let (name, description) = personal_key::parse_create_request(&body)?;
    let (row, key) = personal_key::create_service(&state.mysql, &admin, name, description).await?;
    let item = refreshed_item(state, row, Some(admin.0.id)).await?;
    let bytes = serde_json::to_vec(&CreatedServiceKey { item, key })
        .map_err(|_| FastApiError::unhandled())?;
    Ok(Response::owned_bytes(StatusCode::CREATED, bytes).content_type("application/json"))
}

// SQLAlchemy expires the joined creator at commit. A missing outer-join
// partner remains absent and does not trigger another users query.
async fn refreshed_item(
    state: &AdminState,
    row: personal_key::PersonalKey,
    creator_id: Option<i32>,
) -> Result<ServiceKeyItem, FastApiError> {
    let created_by = if let Some(id) = creator_id {
        let creator: Creator = state
            .mysql
            .fetch_one(
                format!(
                    "SELECT {} FROM users WHERE users.id = {id}",
                    users_projection()
                ),
                (),
            )
            .await
            .map_err(|_| FastApiError::unhandled())?;
        Some(creator.users_user_name)
    } else {
        None
    };
    Ok(ServiceKeyItem {
        id: row.id,
        name: row.name,
        key_prefix: row.key_prefix,
        description: row.description,
        expires_at: pydantic_datetime(row.expires_at),
        last_used_at: pydantic_datetime(row.last_used_at),
        created_at: pydantic_datetime(row.created_at),
        is_active: row.is_active != 0,
        created_by,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn naive(hour: u32, minute: u32, second: u32) -> chrono::NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 9, 21)
            .unwrap()
            .and_hms_opt(hour, minute, second)
            .unwrap()
    }

    fn row() -> ServiceKeyRow {
        ServiceKeyRow {
            id: 5175,
            owner_id: 1,
            name: "audio_biz".to_string(),
            key_prefix: "wg-09zAFAhN...".to_string(),
            description: Some("desc".to_string()),
            expires_at: NaiveDate::from_ymd_opt(9999, 12, 31)
                .unwrap()
                .and_hms_opt(23, 59, 59)
                .unwrap(),
            last_used_at: naive(6, 24, 47),
            created_at: naive(11, 28, 59),
            is_active: 1,
            creator_name: Some("wenbo17".to_string()),
        }
    }

    #[test]
    fn response_shape_matches_pydantic_model() {
        let response = ServiceKeyListResponse {
            items: vec![service_key_item(&row())],
            total: 1,
        };
        let body = serde_json::to_string(&response).unwrap();
        assert_eq!(
            body,
            "{\"items\":[{\"id\":5175,\"name\":\"audio_biz\",\"key_prefix\":\"wg-09zAFAhN...\",\
             \"description\":\"desc\",\"expires_at\":\"9999-12-31T23:59:59\",\
             \"last_used_at\":\"2026-09-21T06:24:47\",\"created_at\":\"2026-09-21T11:28:59\",\
             \"is_active\":true,\"created_by\":\"wenbo17\"}],\"total\":1}"
        );
    }

    #[test]
    fn absent_creator_and_description_serialize_as_null() {
        let mut row = row();
        row.creator_name = None;
        row.description = None;
        row.is_active = 0;
        let item = service_key_item(&row);
        assert_eq!(item.created_by, None);
        assert_eq!(item.description, None);
        assert!(!item.is_active);
        let body = serde_json::to_string(&item).unwrap();
        assert!(body.contains("\"description\":null"));
        assert!(body.contains("\"is_active\":false"));
        assert!(body.contains("\"created_by\":null"));
    }

    #[test]
    fn pydantic_datetime_has_no_fraction_for_second_precision() {
        let dt = NaiveDate::from_ymd_opt(2026, 9, 21)
            .unwrap()
            .and_hms_micro_opt(11, 28, 59, 0)
            .unwrap();
        assert_eq!(pydantic_datetime(dt), "2026-09-21T11:28:59");
    }

    #[test]
    fn pydantic_datetime_renders_microseconds_when_present() {
        let dt = NaiveDate::from_ymd_opt(2026, 9, 21)
            .unwrap()
            .and_hms_micro_opt(11, 28, 59, 123456)
            .unwrap();
        assert_eq!(pydantic_datetime(dt), "2026-09-21T11:28:59.123456");
    }

    /// A recorded statement with the inline `'service'` literal swapped for a
    /// bound parameter: the target SQL must stay token-identical after
    /// whitespace normalization.
    #[test]
    fn service_keys_query_matches_recorded_statement() {
        let recorded = "SELECT api_keys.id AS api_keys_id, api_keys.user_id AS api_keys_user_id, api_keys.key_hash AS api_keys_key_hash, api_keys.key_prefix AS api_keys_key_prefix, api_keys.name AS api_keys_name, api_keys.key_type AS api_keys_key_type, api_keys.description AS api_keys_description, api_keys.expires_at AS api_keys_expires_at, api_keys.last_used_at AS api_keys_last_used_at, api_keys.is_active AS api_keys_is_active, api_keys.created_at AS api_keys_created_at, api_keys.updated_at AS api_keys_updated_at, users.id AS users_id, users.user_name AS users_user_name, users.password_hash AS users_password_hash, users.email AS users_email, users.git_info AS users_git_info, users.is_active AS users_is_active, users.`role` AS users_role, users.auth_source AS users_auth_source, users.preferences AS users_preferences, users.created_at AS users_created_at, users.updated_at AS users_updated_at \nFROM api_keys LEFT OUTER JOIN users ON api_keys.user_id = users.id \nWHERE api_keys.key_type = 'service' ORDER BY api_keys.created_at DESC";
        fn tokens(sql: &str) -> Vec<String> {
            sql.split_whitespace()
                .map(|token| match token {
                    "'service'" => "?".to_string(),
                    other => other.to_string(),
                })
                .collect()
        }
        assert_eq!(tokens(&inventory_query()), tokens(recorded));
    }

    #[tokio::test]
    async fn empty_result_is_an_empty_page() {
        let mysql = wegent_backend_test_support::KindQueryCapture::default();
        let rows = fetch_service_keys(&mysql).await.unwrap();
        assert!(rows.is_empty());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].args, 1);
        // The key type binds as a string, not an integer.
        assert_eq!(queries[0].first_integer, None);
        assert!(queries[0].sql.contains("WHERE api_keys.key_type = ?"));
        assert!(
            queries[0]
                .sql
                .ends_with("ORDER BY api_keys.created_at DESC"),
            "the recorded ordering is preserved: {}",
            queries[0].sql
        );
    }
}

#[cfg(test)]
mod creation_tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value::*};

    #[tokio::test]
    async fn creates_once_for_the_admin_and_only_persists_the_digest_and_prefix() {
        let db = MysqlRows::start(|sql| {
            if sql.contains("FROM users") {
                return vec![("users_user_name", Text("current-name".into()))];
            }
            vec![
                ("id", I32(1)),
                ("name", Text("build".into())),
                ("key_prefix", Text("masked".into())),
                ("description", Text(String::new())),
                ("expires_at", DateTime),
                ("last_used_at", DateTime),
                ("created_at", DateTime),
                ("is_active", I8(1)),
            ]
        })
        .await;
        let state = AdminState {
            mysql: db.mysql.clone(),
        };
        let result = create_service_key(
            &state,
            crate::admin(),
            serde_json::json!({"name":"build","user_id":99}),
        )
        .await
        .unwrap();
        assert_eq!(result.status(), StatusCode::CREATED);
        let brz_http_server::ResponseBody::Owned(body) = result.body() else {
            panic!("expected JSON body")
        };
        let value: serde_json::Value = serde_json::from_slice(body).unwrap();
        assert_eq!(value["created_by"], "current-name");
        let key = value["key"].as_str().unwrap();
        assert_eq!(key.len(), 46);
        let requests: Vec<_> = db
            .requests()
            .into_iter()
            .filter(|q| !q.sql.starts_with("SET "))
            .collect();
        let insert = requests
            .iter()
            .position(|q| q.sql.starts_with("INSERT INTO api_keys"))
            .unwrap();
        let sql = &requests[insert].sql;
        assert!(sql.contains("VALUES (7,") && sql.contains("'service'"));
        assert!(!sql.contains(key));
        assert!(sql.contains(&wegent_identity::flexible_auth::hex_sha256(key.as_bytes())));
        assert!(sql.contains(&format!("{}...", &key[..11])));
        assert_eq!(requests[insert + 1].sql, "COMMIT");
        assert!(requests[insert + 2].sql.contains("FROM api_keys"));
        assert!(
            requests[insert + 3]
                .sql
                .contains("FROM users WHERE users.id = 7")
        );
    }
}
