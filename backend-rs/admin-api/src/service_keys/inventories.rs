// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Administrator key inventories. Only the display prefix may leave storage.
use super::{
    AdminState, AdminUser, FastApiError, KEY_COLUMNS, Listing, ServiceKeyRow, inventory_query,
    pydantic_datetime, users_projection,
};
use crate::paging::parse_query_int;
use serde::Serialize;
use wegent_identity::sql_support::quote_sql_literal;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginReleaseKey {
    id: i32,
    name: String,
    key_prefix: String,
    description: Option<String>,
    expires_at: String,
    last_used_at: String,
    created_at: String,
    is_active: bool,
    created_by: Option<String>,
}

#[brz_http_server::get("/api/admin/plugin-release-keys")]
async fn list_plugin_release_keys(
    #[inject(state)] state: &AdminState,
    #[auth] _admin: AdminUser,
) -> Result<Listing<PluginReleaseKey>, FastApiError> {
    let rows: Vec<ServiceKeyRow> = state
        .mysql
        .fetch_all(inventory_query(), ("plugin_release",))
        .await
        .map_err(|_| FastApiError::unhandled())?;
    Ok(Listing::all(
        rows.into_iter()
            .map(|row| PluginReleaseKey {
                id: row.id,
                name: row.name,
                key_prefix: row.key_prefix,
                description: row.description,
                expires_at: pydantic_datetime(row.expires_at),
                last_used_at: pydantic_datetime(row.last_used_at),
                created_at: pydantic_datetime(row.created_at),
                is_active: row.is_active != 0,
                created_by: row.creator_name,
            })
            .collect(),
    ))
}

#[derive(Serialize)]
struct PersonalKey {
    id: i32,
    user_id: i32,
    user_name: String,
    name: String,
    key_prefix: String,
    description: Option<String>,
    expires_at: String,
    last_used_at: String,
    created_at: String,
    is_active: bool,
}

fn personal_query(search: Option<&str>) -> String {
    let mut query = format!(
        "SELECT {KEY_COLUMNS}, {} FROM api_keys INNER JOIN users ON api_keys.user_id = users.id WHERE api_keys.key_type = 'personal'",
        users_projection()
    );
    if let Some(search) = search.filter(|s| !s.is_empty()) {
        let pattern = quote_sql_literal(&format!("%{search}%"));
        query.push_str(&format!(" AND (lower(users.user_name) LIKE lower({pattern}) OR lower(api_keys.name) LIKE lower({pattern}))"));
    }
    query
}

#[brz_http_server::get("/api/admin/personal-keys")]
async fn list_personal_keys(
    #[inject(state)] state: &AdminState,
    #[auth] _admin: AdminUser,
    page: Option<String>,
    limit: Option<String>,
    search: Option<String>,
) -> Result<Listing<PersonalKey>, FastApiError> {
    let page = parse_query_int(page.as_deref(), "page", 1, Some(1), None)?;
    let limit = parse_query_int(limit.as_deref(), "limit", 50, Some(1), Some(100))?;
    let offset = i128::from(page - 1) * i128::from(limit);
    let query = personal_query(search.as_deref());
    let total: i64 = state
        .mysql
        .fetch_one(
            format!("SELECT count(*) AS count_1 FROM ({query}) AS anon_1"),
            (),
        )
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let rows: Vec<ServiceKeyRow> = state
        .mysql
        .fetch_all(
            format!("{query} ORDER BY api_keys.created_at DESC LIMIT {offset}, {limit}"),
            (),
        )
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        items.push(PersonalKey {
            id: row.id,
            user_id: row.owner_id,
            user_name: row.creator_name.ok_or_else(FastApiError::unhandled)?,
            name: row.name,
            key_prefix: row.key_prefix,
            description: row.description,
            expires_at: pydantic_datetime(row.expires_at),
            last_used_at: pydantic_datetime(row.last_used_at),
            created_at: pydantic_datetime(row.created_at),
            is_active: row.is_active != 0,
        });
    }
    Ok(Listing { items, total })
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value::*};

    #[tokio::test]
    async fn inventories_keep_distinct_owner_and_pagination_contracts() {
        let db = MysqlRows::start(|sql| {
            if sql.starts_with("SELECT count(*)") {
                return vec![("count_1", I64(3))];
            }
            vec![
                ("api_keys_id", I32(1)),
                ("api_keys_user_id", I32(42)),
                ("api_keys_name", Text("build".into())),
                ("api_keys_key_prefix", Text("prefix".into())),
                ("api_keys_description", Null),
                ("api_keys_expires_at", DateTime),
                ("api_keys_last_used_at", DateTime),
                ("api_keys_created_at", DateTime),
                ("api_keys_is_active", I8(0)),
                ("users_user_name", Text("owner".into())),
            ]
        })
        .await;
        let state = AdminState {
            mysql: db.mysql.clone(),
        };
        let personal = list_personal_keys(
            &state,
            crate::admin(),
            Some("2".into()),
            Some("1".into()),
            Some("o'ne".into()),
        )
        .await
        .unwrap();
        assert_eq!(personal.total, 3);
        assert_eq!(personal.items[0].user_id, 42);
        let queries = db.queries();
        assert!(queries[1].ends_with("LIMIT 1, 1"));
        assert!(
            queries
                .iter()
                .all(|q| q.contains("'%o\\'ne%'") && q.contains("INNER JOIN"))
        );
        let plugin = serde_json::to_value(
            list_plugin_release_keys(&state, crate::admin())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(plugin["items"][0]["createdBy"], "owner");
        assert_eq!(plugin["items"][0]["isActive"], false);
        assert_eq!(plugin["items"][0]["keyPrefix"], "prefix");
        assert!(plugin["items"][0].get("key").is_none());
    }
}
