// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/admin/marketplace-plugins` — the official and enterprise plugin
//! catalog managed by administrators.
//!
//! Mirrors `app.api.endpoints.admin.marketplace.list_marketplace_plugins`:
//! require an authenticated admin (`app.core.security.get_admin_user`),
//! count and page the managed plugin identities, then render each row together
//! with its latest release (`_plugin_response`).
use brz_mysql::{FromMysqlRow, Json, Mysql};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wegent_backend_persistence::sql_support::{contains_pattern, quote_sql_literal};
use wegent_http_compat::FastApiError;
use wegent_identity::auth::AdminUser;
use wegent_python_compat::json_compat::{python_str, python_truthy};

use crate::CatalogState;

/// `PLUGIN_CATALOG_NAMESPACES` in source order.
const CATALOG_NAMESPACES: &str = "'wework-official', 'enterprise'";
/// `PLUGIN_MANAGED_STATUSES` in source order.
const MANAGED_STATUSES: &str = "'published', 'unpublished'";

/// `db.query(Plugin, PluginRelease).outerjoin(...)` rendered by SQLAlchemy.
const MANAGED_PLUGINS_QUERY: &str = "SELECT plugins.id AS plugins_id, \
     plugins.catalog_namespace AS plugins_catalog_namespace, \
     plugins.slug AS plugins_slug, plugins.name AS plugins_name, \
     plugins.display_name AS plugins_display_name, plugins.summary AS plugins_summary, \
     plugins.description_md AS plugins_description_md, \
     plugins.listing_type AS plugins_listing_type, \
     plugins.source_type AS plugins_source_type, \
     plugins.source_provider AS plugins_source_provider, \
     plugins.owner_user_id AS plugins_owner_user_id, \
     plugins.origin_plugin_id AS plugins_origin_plugin_id, \
     plugins.category AS plugins_category, plugins.keywords_json AS plugins_keywords_json, \
     plugins.interface_json AS plugins_interface_json, \
     plugins.visibility AS plugins_visibility, plugins.allow_copy AS plugins_allow_copy, \
     plugins.status AS plugins_status, \
     plugins.latest_release_id AS plugins_latest_release_id, \
     plugins.featured_rank AS plugins_featured_rank, \
     plugins.created_at AS plugins_created_at, plugins.updated_at AS plugins_updated_at, \
     plugins.published_at AS plugins_published_at, \
     plugin_releases.id AS plugin_releases_id, \
     plugin_releases.plugin_id AS plugin_releases_plugin_id, \
     plugin_releases.version AS plugin_releases_version, \
     plugin_releases.manifest_json AS plugin_releases_manifest_json, \
     plugin_releases.interface_json AS plugin_releases_interface_json, \
     plugin_releases.release_notes AS plugin_releases_release_notes, \
     plugin_releases.storage_key AS plugin_releases_storage_key, \
     plugin_releases.sha256 AS plugin_releases_sha256, \
     plugin_releases.size_bytes AS plugin_releases_size_bytes, \
     plugin_releases.status AS plugin_releases_status, \
     plugin_releases.scan_status AS plugin_releases_scan_status, \
     plugin_releases.scan_report_json AS plugin_releases_scan_report_json, \
     plugin_releases.created_by_user_id AS plugin_releases_created_by_user_id, \
     plugin_releases.publication_revision_id AS plugin_releases_publication_revision_id, \
     plugin_releases.source_commit_sha AS plugin_releases_source_commit_sha, \
     plugin_releases.created_at AS plugin_releases_created_at, \
     plugin_releases.published_at AS plugin_releases_published_at \n\
     FROM plugins LEFT OUTER JOIN plugin_releases \
     ON plugin_releases.id = plugins.latest_release_id \n\
     WHERE";

/// `count(*) AS count_1` row.
#[derive(Debug, FromMysqlRow)]
struct CountRow {
    #[mysql(rename = "count_1")]
    count: i64,
}

/// The joined row; only the response-driving columns are mapped. The release
/// half is nullable through the outer join.
#[derive(Debug, FromMysqlRow)]
struct PluginRow {
    #[mysql(rename = "plugins_id")]
    id: i64,
    #[mysql(rename = "plugins_catalog_namespace")]
    catalog_namespace: String,
    #[mysql(rename = "plugins_slug")]
    slug: String,
    #[mysql(rename = "plugins_name")]
    name: String,
    #[mysql(rename = "plugins_display_name")]
    display_name: String,
    #[mysql(rename = "plugins_summary")]
    summary: String,
    #[mysql(rename = "plugins_description_md")]
    description_md: String,
    #[mysql(rename = "plugins_status")]
    status: String,
    #[mysql(rename = "plugins_featured_rank")]
    featured_rank: i32,
    #[mysql(rename = "plugins_created_at")]
    created_at: chrono::NaiveDateTime,
    #[mysql(rename = "plugins_updated_at")]
    updated_at: chrono::NaiveDateTime,
    #[mysql(rename = "plugin_releases_version")]
    release_version: Option<String>,
    #[mysql(rename = "plugin_releases_manifest_json")]
    release_manifest: Option<Json<Value>>,
}

/// `AdminMarketplacePlugin` in pydantic field order.
#[derive(Debug, Serialize)]
struct AdminMarketplacePlugin {
    id: i64,
    catalog_namespace: String,
    name: String,
    display_name: String,
    description: String,
    version: Option<String>,
    author: Option<String>,
    featured_rank: i32,
    is_listed: bool,
    created_at: String,
    updated_at: String,
}

/// `AdminMarketplacePluginList`.
#[derive(Debug, Serialize)]
struct AdminMarketplacePluginList {
    items: Vec<AdminMarketplacePlugin>,
    total: i64,
    page: i64,
    limit: i64,
}

/// Query parameters with FastAPI defaults and bounds.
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
    #[serde(default)]
    score_order: Option<String>,
}

#[derive(Debug)]
struct Params {
    page: i64,
    limit: i64,
    search: String,
    listing_status: String,
    source: String,
    score_order: String,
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
        if !matches!(source.as_str(), "all" | "wework-official" | "enterprise") {
            errors.push(pattern_error(
                "source",
                &source,
                "^(all|wework-official|enterprise)$",
            ));
        }
        let score_order = self.score_order.unwrap_or_else(|| "desc".into());
        if !matches!(score_order.as_str(), "asc" | "desc") {
            errors.push(pattern_error("score_order", &score_order, "^(asc|desc)$"));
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
            score_order,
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

/// `GET /api/admin/marketplace-plugins`.
#[brz_http_server::get("/api/admin/marketplace-plugins")]
async fn list_marketplace_plugins(
    #[inject(state)] state: &CatalogState,
    #[auth] _admin: AdminUser,
    query: brz_http_server::Query<ListQuery>,
) -> Result<AdminMarketplacePluginList, FastApiError> {
    let params = ListQuery {
        page: query.page.clone(),
        limit: query.limit.clone(),
        search: query.search.clone(),
        listing_status: query.listing_status.clone(),
        source: query.source.clone(),
        score_order: query.score_order.clone(),
    }
    .validated()?;
    list(&state.mysql, &params).await
}

fn filters(params: &Params) -> String {
    let mut sql = format!(
        "plugins.catalog_namespace IN ({CATALOG_NAMESPACES}) \
         AND plugins.status IN ({MANAGED_STATUSES})"
    );
    let search = params.search.trim();
    if !search.is_empty() {
        let like = contains_pattern(search);
        sql.push_str(&format!(
            " AND ({})",
            ["name", "slug", "display_name", "summary", "description_md"]
                .iter()
                .map(|column| format!("plugins.{column} LIKE {like}"))
                .collect::<Vec<_>>()
                .join(" OR ")
        ));
    }
    match params.listing_status.as_str() {
        "listed" => sql.push_str(" AND plugins.status = 'published'"),
        "unlisted" => sql.push_str(" AND plugins.status = 'unpublished'"),
        _ => {}
    }
    if params.source != "all" {
        sql.push_str(&format!(
            " AND plugins.catalog_namespace = {}",
            quote_sql_literal(&params.source)
        ));
    }
    sql
}

async fn list<M: Mysql>(
    mysql: &M,
    params: &Params,
) -> Result<AdminMarketplacePluginList, FastApiError> {
    let where_clause = filters(params);
    let count_sql = format!(
        "SELECT count(*) AS count_1 \n\
         FROM (SELECT plugins.id AS plugins_id \n\
         FROM plugins \n\
         WHERE {where_clause}) AS anon_1"
    );
    let total: CountRow = mysql
        .fetch_one(count_sql.as_str(), ())
        .await
        .map_err(internal)?;
    let order = if params.score_order == "asc" {
        "plugins.featured_rank ASC"
    } else {
        "plugins.featured_rank DESC"
    };
    let select_sql = format!(
        "{MANAGED_PLUGINS_QUERY} {where_clause} ORDER BY CASE WHEN (plugins.catalog_namespace = \
         'wework-official') THEN 1 ELSE 0 END DESC, {order}, plugins.updated_at DESC, \
         plugins.id DESC \n LIMIT {}, {}",
        (params.page - 1).saturating_mul(params.limit),
        params.limit,
    );
    let rows: Vec<PluginRow> = mysql
        .fetch_all(select_sql.as_str(), ())
        .await
        .map_err(internal)?;
    let items = rows
        .iter()
        .map(plugin_response)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(AdminMarketplacePluginList {
        items,
        total: total.count,
        page: params.page,
        limit: params.limit,
    })
}

fn internal(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "admin marketplace plugin dependency failure");
    FastApiError::unhandled()
}

/// `_plugin_response(plugin, release)`.
fn plugin_response(row: &PluginRow) -> Result<AdminMarketplacePlugin, FastApiError> {
    // `AdminMarketplacePlugin.featured_rank` is bounded `ge=0, le=100` by the
    // response model.
    if !(0..=100).contains(&row.featured_rank) {
        return Err(FastApiError::unhandled());
    }
    let name = first_truthy(&row.name, &row.slug).to_string();
    let display_name = first_truthy(&row.display_name, &name).to_string();
    let description = first_truthy(&row.summary, &row.description_md).to_string();
    let author = manifest_author(row.release_manifest.as_ref());
    Ok(AdminMarketplacePlugin {
        id: row.id,
        catalog_namespace: row.catalog_namespace.clone(),
        name,
        display_name,
        description,
        version: row.release_version.clone(),
        author,
        featured_rank: row.featured_rank,
        is_listed: row.status == "published",
        created_at: isoformat(row.created_at),
        updated_at: isoformat(row.updated_at),
    })
}

/// `_plugin_response`'s manifest author: a dict contributes its `name`, and
/// only a truthy value renders (`str(author) if author else None`).
fn manifest_author(manifest: Option<&Json<Value>>) -> Option<String> {
    let manifest = manifest?.0.as_object()?;
    let author = manifest.get("author")?;
    let author = match author {
        Value::Object(object) => object.get("name")?,
        value => value,
    };
    python_truthy(author).then(|| python_str(author))
}

/// Python `a or b` for the source's string fields.
fn first_truthy<'a>(first: &'a str, second: &'a str) -> &'a str {
    if first.is_empty() { second } else { first }
}

/// `datetime.isoformat()`: seconds, plus six-digit microseconds when nonzero.
fn isoformat(value: chrono::NaiveDateTime) -> String {
    if value.and_utc().timestamp_subsec_nanos() == 0 {
        value.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        value.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row() -> PluginRow {
        PluginRow {
            id: 2,
            catalog_namespace: "wework-official".to_owned(),
            slug: "dingtalk".to_owned(),
            name: "dingtalk".to_owned(),
            display_name: "钉钉".to_owned(),
            summary: "通过 DWS 使用钉钉协作与办公能力。".to_owned(),
            description_md: String::new(),
            status: "published".to_owned(),
            featured_rank: 90,
            created_at: chrono::NaiveDate::from_ymd_opt(2026, 8, 6)
                .expect("date")
                .and_hms_micro_opt(15, 52, 45, 317_162)
                .expect("time"),
            updated_at: chrono::NaiveDate::from_ymd_opt(2026, 12, 16)
                .expect("date")
                .and_hms_micro_opt(22, 6, 58, 551_801)
                .expect("time"),
            release_version: Some("0.3.9".to_owned()),
            release_manifest: Some(Json(serde_json::json!({"author": {"name": "Wegent"}}))),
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
    fn response_matches_the_recorded_item() {
        let item = plugin_response(&row()).expect("recorded item");
        assert_eq!(
            serde_json::to_string(&item).expect("serializes"),
            "{\"id\":2,\"catalog_namespace\":\"wework-official\",\"name\":\"dingtalk\",\
             \"display_name\":\"钉钉\",\"description\":\"通过 DWS 使用钉钉协作与办公能力。\",\
             \"version\":\"0.3.9\",\"author\":\"Wegent\",\"featured_rank\":90,\
             \"is_listed\":true,\"created_at\":\"2026-08-06T15:52:45.317162\",\
             \"updated_at\":\"2026-12-16T22:06:58.551801\"}"
        );
    }

    #[test]
    fn absent_release_and_empty_strings_fall_back_like_the_source() {
        let mut row = row();
        row.name = String::new();
        row.display_name = String::new();
        row.summary = String::new();
        row.status = "unpublished".to_owned();
        row.release_version = None;
        row.release_manifest = None;
        let item = plugin_response(&row).expect("item");
        assert_eq!(item.name, "dingtalk");
        assert_eq!(item.display_name, "dingtalk");
        assert_eq!(item.description, "");
        assert_eq!(item.version, None);
        assert_eq!(item.author, None);
        assert!(!item.is_listed);
    }

    #[test]
    fn out_of_range_featured_rank_is_a_response_model_error() {
        let mut invalid = row();
        invalid.featured_rank = 101;
        assert!(plugin_response(&invalid).is_err());
        invalid.featured_rank = -1;
        assert!(plugin_response(&invalid).is_err());
    }

    #[test]
    fn query_pattern_errors_match_fastapi() {
        let error = ListQuery {
            listing_status: Some("bad".to_owned()),
            source: Some("nope".to_owned()),
            score_order: Some("up".to_owned()),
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
        assert_eq!(
            body["errors"][2]["loc"],
            serde_json::json!(["query", "score_order"])
        );
    }

    #[test]
    fn falsy_manifest_authors_render_none() {
        for author in [
            serde_json::json!(null),
            serde_json::json!(false),
            serde_json::json!(0),
            serde_json::json!(""),
            serde_json::json!([]),
            serde_json::json!({}),
            serde_json::json!({"name": ""}),
            serde_json::json!({"name": 0}),
        ] {
            let mut row = row();
            row.release_manifest = Some(Json(serde_json::json!({"author": author})));
            assert_eq!(
                plugin_response(&row).expect("item").author,
                None,
                "author {author}"
            );
        }

        let mut row = row();
        row.release_manifest = Some(Json(serde_json::json!({"author": {"name": "Wegent"}})));
        assert_eq!(
            plugin_response(&row).expect("item").author.as_deref(),
            Some("Wegent")
        );
        row.release_manifest = Some(Json(serde_json::json!({"author": true})));
        assert_eq!(
            plugin_response(&row).expect("item").author.as_deref(),
            Some("True")
        );
        // A non-object manifest behaves like the source's `{}`.
        row.release_manifest = Some(Json(serde_json::json!(["not", "an", "object"])));
        assert_eq!(plugin_response(&row).expect("item").author, None);
    }
}
