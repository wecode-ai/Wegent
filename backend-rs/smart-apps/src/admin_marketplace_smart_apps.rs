// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/admin/marketplace-smart-apps` — official and user-published
//! Smart apps visible to everyone, with their marketplace curation fields.
//!
//! Mirrors `app.api.endpoints.admin.marketplace.list_marketplace_smart_apps`:
//! require an authenticated admin (`app.core.security.get_admin_user`),
//! count and page the public published rows, then render each row through
//! `_smart_app_response` (including the presigned icon URL).
use brz_json::OpaqueJson;
use brz_mysql::{FromMysqlRow, Json};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wegent_backend_persistence::sql_support::{contains_pattern, quote_sql_literal};
use wegent_http_compat::FastApiError;
use wegent_identity::auth::AdminUser;
use wegent_python_compat::json_compat::python_truthy;

use crate::SmartAppsState;
use crate::smart_apps_download::artifact::presign_download_url;

/// `db.query(SmartApp, User.user_name)` projection with the owner-name join.
const SMART_APPS_QUERY: &str = "SELECT smart_apps.id AS smart_apps_id, \
     smart_apps.owner_user_id AS smart_apps_owner_user_id, \
     smart_apps.name AS smart_apps_name, \
     smart_apps.display_name AS smart_apps_display_name, \
     smart_apps.summary AS smart_apps_summary, \
     smart_apps.description_md AS smart_apps_description_md, \
     smart_apps.source_type AS smart_apps_source_type, \
     smart_apps.visibility AS smart_apps_visibility, \
     smart_apps.status AS smart_apps_status, \
     smart_apps.tags_json AS smart_apps_tags_json, \
     smart_apps.icon_storage_key AS smart_apps_icon_storage_key, \
     smart_apps.screenshots_json AS smart_apps_screenshots_json, \
     smart_apps.extensions_json AS smart_apps_extensions_json, \
     smart_apps.latest_release_id AS smart_apps_latest_release_id, \
     smart_apps.featured_rank AS smart_apps_featured_rank, \
     smart_apps.is_listed AS smart_apps_is_listed, \
     smart_apps.created_at AS smart_apps_created_at, \
     smart_apps.updated_at AS smart_apps_updated_at, \
     smart_apps.published_at AS smart_apps_published_at, \
     users.user_name AS users_user_name \n\
     FROM smart_apps LEFT OUTER JOIN users ON users.id = smart_apps.owner_user_id \n\
     WHERE {filters}";

#[derive(Debug, FromMysqlRow)]
struct CountRow {
    #[mysql(rename = "count_1")]
    count: i64,
}

/// One joined row; only the response-driving columns are mapped.
#[derive(Debug, FromMysqlRow)]
struct SmartAppRow {
    #[mysql(rename = "smart_apps_id")]
    id: i64,
    #[mysql(rename = "smart_apps_owner_user_id")]
    owner_user_id: i64,
    #[mysql(rename = "smart_apps_name")]
    name: String,
    #[mysql(rename = "smart_apps_display_name")]
    display_name: String,
    #[mysql(rename = "smart_apps_summary")]
    summary: String,
    #[mysql(rename = "smart_apps_description_md")]
    description_md: String,
    #[mysql(rename = "smart_apps_tags_json")]
    tags_json: Json<OpaqueJson>,
    #[mysql(rename = "smart_apps_icon_storage_key")]
    icon_storage_key: String,
    #[mysql(rename = "smart_apps_featured_rank")]
    featured_rank: i32,
    #[mysql(rename = "smart_apps_is_listed")]
    is_listed: i8,
    #[mysql(rename = "users_user_name")]
    publisher_user_name: Option<String>,
}

/// `AdminMarketplaceSmartApp` in pydantic field order.
#[derive(Debug, Serialize)]
struct AdminMarketplaceSmartApp {
    id: i64,
    name: String,
    display_name: String,
    summary: String,
    description_md: String,
    tags: Vec<String>,
    icon_url: String,
    publisher_user_name: Option<String>,
    is_system: bool,
    featured_rank: i32,
    is_listed: bool,
    needs_metadata: bool,
}

/// `AdminMarketplaceSmartAppList`.
#[derive(Debug, Serialize)]
struct AdminMarketplaceSmartAppList {
    items: Vec<AdminMarketplaceSmartApp>,
    total: i64,
    page: i64,
    limit: i64,
}

/// Query parameters with the source defaults and bounds.
#[derive(Debug, Default, Deserialize)]
struct ListQuery {
    #[serde(default)]
    page: Option<String>,
    #[serde(default)]
    limit: Option<String>,
    #[serde(default)]
    search: Option<String>,
    #[serde(default)]
    listing_status: Option<String>,
    #[serde(default)]
    source: Option<String>,
}

#[derive(Debug)]
struct Params {
    page: i64,
    limit: i64,
    search: String,
    listing_status: String,
    source: String,
}

impl ListQuery {
    fn validated(self) -> Result<Params, FastApiError> {
        let mut errors = Vec::new();
        let page = parse_int(self.page.as_deref(), "page", 1, 1, i64::MAX, &mut errors);
        let limit = parse_int(self.limit.as_deref(), "limit", 50, 1, 200, &mut errors);
        let search = self.search.unwrap_or_default();
        if search.chars().count() > 100 {
            errors.push(serde_json::json!({
                "type": "string_too_long",
                "loc": ["query", "search"],
                "msg": "String should have at most 100 characters",
                "input": search,
                "ctx": {"max_length": 100},
            }));
        }
        let listing_status = self.listing_status.unwrap_or_else(|| "all".into());
        if !matches!(listing_status.as_str(), "all" | "listed" | "unlisted") {
            errors.push(pattern_error(
                "listing_status",
                &listing_status,
                "^(all|listed|unlisted)$",
            ));
        }
        let source = self.source.unwrap_or_else(|| "all".into());
        if !matches!(source.as_str(), "all" | "official" | "user") {
            errors.push(pattern_error("source", &source, "^(all|official|user)$"));
        }
        if !errors.is_empty() {
            return Err(FastApiError::request_validation(errors));
        }
        Ok(Params {
            page,
            limit,
            search,
            listing_status,
            source,
        })
    }
}

fn parse_int(
    raw: Option<&str>,
    field: &str,
    default: i64,
    min: i64,
    max: i64,
    errors: &mut Vec<Value>,
) -> i64 {
    let Some(raw) = raw else {
        return default;
    };
    match raw.parse::<i64>() {
        Ok(value) if value < min => {
            errors.push(serde_json::json!({
                "type": "greater_than_equal",
                "loc": ["query", field],
                "msg": format!("Input should be greater than or equal to {min}"),
                "input": raw,
                "ctx": {"ge": min},
            }));
            default
        }
        Ok(value) if value > max => {
            errors.push(serde_json::json!({
                "type": "less_than_equal",
                "loc": ["query", field],
                "msg": format!("Input should be less than or equal to {max}"),
                "input": raw,
                "ctx": {"le": max},
            }));
            default
        }
        Ok(value) => value,
        Err(_) => {
            errors.push(serde_json::json!({
                "type": "int_parsing",
                "loc": ["query", field],
                "msg": "Input should be a valid integer, unable to parse string as an integer",
                "input": raw,
            }));
            default
        }
    }
}

/// FastAPI's `Query(..., pattern=...)` validation error.
fn pattern_error(field: &str, input: &str, pattern: &str) -> Value {
    serde_json::json!({
        "type": "string_pattern_mismatch",
        "loc": ["query", field],
        "msg": format!("String should match pattern '{pattern}'"),
        "input": input,
        "ctx": {"pattern": pattern},
    })
}

/// `GET /api/admin/marketplace-smart-apps`.
#[brz_http_server::get("/api/admin/marketplace-smart-apps")]
async fn list_marketplace_smart_apps(
    #[inject(state)] state: &SmartAppsState,
    #[auth] _admin: AdminUser,
    query: brz_http_server::Query<ListQuery>,
) -> Result<AdminMarketplaceSmartAppList, FastApiError> {
    let params = ListQuery {
        page: query.page.clone(),
        limit: query.limit.clone(),
        search: query.search.clone(),
        listing_status: query.listing_status.clone(),
        source: query.source.clone(),
    }
    .validated()?;
    list(state, &params).await
}

fn filters(params: &Params) -> String {
    let mut sql = "smart_apps.status = 'published' AND smart_apps.visibility = 'public'".to_owned();
    let search = params.search.trim();
    if !search.is_empty() {
        let like = contains_pattern(search);
        sql.push_str(&format!(
            " AND ({})",
            ["name", "display_name", "summary", "description_md"]
                .iter()
                .map(|column| format!("smart_apps.{column} LIKE {like}"))
                .collect::<Vec<_>>()
                .join(" OR ")
        ));
    }
    match params.listing_status.as_str() {
        "listed" => sql.push_str(" AND smart_apps.is_listed IS true"),
        "unlisted" => sql.push_str(" AND smart_apps.is_listed IS false"),
        _ => {}
    }
    if params.source != "all" {
        sql.push_str(&format!(
            " AND smart_apps.source_type = {}",
            quote_sql_literal(&params.source)
        ));
    }
    sql
}

async fn list(
    state: &SmartAppsState,
    params: &Params,
) -> Result<AdminMarketplaceSmartAppList, FastApiError> {
    let where_clause = filters(params);
    let count_sql = format!(
        "SELECT count(*) AS count_1 \n\
         FROM (SELECT smart_apps.id AS smart_apps_id \n\
         FROM smart_apps \n\
         WHERE {where_clause}) AS anon_1"
    );
    let total: CountRow = state
        .mysql
        .fetch_one(count_sql.as_str(), ())
        .await
        .map_err(internal)?;
    let select_sql = format!(
        "{} ORDER BY smart_apps.featured_rank DESC, CASE WHEN (smart_apps.source_type = \
         'official') THEN 1 ELSE 0 END DESC, smart_apps.updated_at DESC, smart_apps.id DESC \n \
         LIMIT {}, {}",
        SMART_APPS_QUERY.replace("{filters}", &where_clause),
        (params.page - 1).saturating_mul(params.limit),
        params.limit,
    );
    let rows: Vec<SmartAppRow> = state
        .mysql
        .fetch_all(select_sql.as_str(), ())
        .await
        .map_err(internal)?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(smart_app_response(row).await?);
    }
    Ok(AdminMarketplaceSmartAppList {
        items,
        total: total.count,
        page: params.page,
        limit: params.limit,
    })
}

fn internal(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "admin marketplace smart app dependency failure");
    FastApiError::unhandled()
}

/// `_smart_app_response`: presign the icon once, then render the item.
async fn smart_app_response(row: &SmartAppRow) -> Result<AdminMarketplaceSmartApp, FastApiError> {
    let icon_url = if row.icon_storage_key.is_empty() {
        String::new()
    } else {
        // The admin route does not translate a storage failure into the
        // Smart app download `503`; it reaches the source's generic `500`.
        presign_download_url(&row.icon_storage_key)
            .await
            .map_err(|_| FastApiError::unhandled())?
    };
    let tags = tags_from_json(&row.tags_json.0.to_value())?;
    Ok(AdminMarketplaceSmartApp {
        id: row.id,
        name: row.name.clone(),
        display_name: row.display_name.clone(),
        summary: row.summary.clone(),
        description_md: row.description_md.clone(),
        tags,
        icon_url,
        publisher_user_name: row.publisher_user_name.clone(),
        is_system: row.owner_user_id == 0,
        featured_rank: row.featured_rank,
        is_listed: row.is_listed != 0,
        needs_metadata: needs_metadata(row),
    })
}

/// `list(app.tags_json or [])` followed by the response model's `list[str]`.
fn tags_from_json(value: &Value) -> Result<Vec<String>, FastApiError> {
    // `tags_json or []`: every falsy value selects the empty list.
    if !python_truthy(value) {
        return Ok(Vec::new());
    }
    let items: Vec<Value> = match value {
        Value::Array(items) => items.clone(),
        // `list(dict)` yields its keys and `list(str)` its characters.
        Value::Object(object) => object
            .keys()
            .map(|key| Value::String(key.clone()))
            .collect(),
        Value::String(text) => text
            .chars()
            .map(|character| Value::String(character.to_string()))
            .collect(),
        // A truthy number or boolean is not iterable in the source
        // (`TypeError`).
        _ => return Err(FastApiError::unhandled()),
    };
    items
        .into_iter()
        .map(|item| match item {
            Value::String(text) => Ok(text),
            _ => Err(FastApiError::unhandled()),
        })
        .collect()
}

/// `not (summary and description_md and tags_json and icon_storage_key)`.
fn needs_metadata(row: &SmartAppRow) -> bool {
    !(!row.summary.is_empty()
        && !row.description_md.is_empty()
        && python_truthy(&row.tags_json.0.to_value())
        && !row.icon_storage_key.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row() -> SmartAppRow {
        SmartAppRow {
            id: 15,
            owner_user_id: 0,
            name: "tingwen-chenggao".to_owned(),
            display_name: "听文成稿".to_owned(),
            summary: "summary".to_owned(),
            description_md: "description".to_owned(),
            tags_json: Json(OpaqueJson::from_serializable(serde_json::json!([
                "daily_work"
            ]))),
            icon_storage_key: "assets/15/icon.png".to_owned(),
            featured_rank: 0,
            is_listed: 1,
            publisher_user_name: Some("mingde".to_owned()),
        }
    }

    #[test]
    fn search_escapes_only_the_supplied_term() {
        let params = ListQuery {
            search: Some(" 50%_a/b ".into()),
            ..Default::default()
        }
        .validated()
        .unwrap();
        assert!(filters(&params).contains(" LIKE concat('%', '50/%/_a//b', '%') ESCAPE '/'"));
    }

    #[test]
    fn needs_metadata_follows_the_source_predicate() {
        assert!(!needs_metadata(&row()));
        let mut partial = row();
        partial.icon_storage_key = String::new();
        assert!(needs_metadata(&partial));
        let mut empty_tags = row();
        empty_tags.tags_json = Json(OpaqueJson::from_serializable(serde_json::json!([])));
        assert!(needs_metadata(&empty_tags));
    }

    #[test]
    fn query_pattern_errors_match_fastapi() {
        let error = ListQuery {
            listing_status: Some("bad".to_owned()),
            source: Some("nope".to_owned()),
            ..ListQuery::default()
        }
        .validated()
        .expect_err("invalid query");
        assert_eq!(
            error.status(),
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
        );
        let body = error.body_json();
        assert_eq!(body["error_code"], 422);
        assert_eq!(body["detail"], "Request parameter validation failed");
        assert_eq!(body["errors"][0]["type"], "string_pattern_mismatch");
        assert_eq!(
            body["errors"][0]["loc"],
            serde_json::json!(["query", "listing_status"])
        );
        assert_eq!(
            body["errors"][0]["ctx"]["pattern"],
            "^(all|listed|unlisted)$"
        );
        assert_eq!(
            body["errors"][1]["loc"],
            serde_json::json!(["query", "source"])
        );
    }

    #[test]
    fn tags_follow_python_list_conversion_and_validation() {
        use serde_json::json;

        assert_eq!(tags_from_json(&json!(["a", "b"])).unwrap(), ["a", "b"]);
        assert_eq!(tags_from_json(&json!(null)).unwrap(), Vec::<String>::new());
        assert_eq!(tags_from_json(&json!(false)).unwrap(), Vec::<String>::new());
        assert_eq!(tags_from_json(&json!(0)).unwrap(), Vec::<String>::new());
        // Non-string entries fail the response model's `list[str]`.
        assert!(tags_from_json(&json!(["a", 1])).is_err());
        // A truthy number or boolean is not iterable in the source
        // (`TypeError`).
        assert!(tags_from_json(&json!(5)).is_err());
        assert!(tags_from_json(&json!(true)).is_err());
        // `list(dict)` yields keys and `list(str)` its characters.
        assert_eq!(tags_from_json(&json!({"a": 1})).unwrap(), ["a"]);
        assert_eq!(tags_from_json(&json!("ab")).unwrap(), ["a", "b"]);
    }

    #[test]
    fn item_shape_matches_the_recorded_fields() {
        let item = AdminMarketplaceSmartApp {
            id: 15,
            name: "tingwen-chenggao".to_owned(),
            display_name: "听文成稿".to_owned(),
            summary: "summary".to_owned(),
            description_md: "description".to_owned(),
            tags: vec!["daily_work".to_owned()],
            icon_url: "http://s3/icon".to_owned(),
            publisher_user_name: Some("mingde".to_owned()),
            is_system: true,
            featured_rank: 0,
            is_listed: true,
            needs_metadata: false,
        };
        assert_eq!(
            serde_json::to_string(&item).expect("serializes"),
            "{\"id\":15,\"name\":\"tingwen-chenggao\",\"display_name\":\"听文成稿\",\
             \"summary\":\"summary\",\"description_md\":\"description\",\
             \"tags\":[\"daily_work\"],\"icon_url\":\"http://s3/icon\",\
             \"publisher_user_name\":\"mingde\",\"is_system\":true,\
             \"featured_rank\":0,\"is_listed\":true,\"needs_metadata\":false}"
        );
    }
}
