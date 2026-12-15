// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/plugins/marketplace/{plugin_id}` and
//! `GET /api/plugins/marketplace/{plugin_id}/releases` service logic.
//!
//! Port of `PluginMarketplaceService.get_plugin` (`_published_plugin`,
//! `_latest_release`, `_to_marketplace_item`) and `list_releases`
//! (`_release_item`) in `app/services/plugin_marketplace_service.py`.

use std::collections::{HashMap, HashSet};

use brz_mysql::{Mysql, MysqlError};
use chrono::NaiveDateTime;

use super::db::{PluginReleaseRow, PluginRow, UserRepository};
use super::models::{MarketplaceItem, ReleaseItem, ReleaseListResponse};
use super::service::{
    MarketplaceItemInput, can_access_plugin, load_access_context, marketplace_item,
    plugin_device_rows, select_installed,
};
use crate::permissions::EntityResolvers;

/// A request-level failure of the marketplace detail endpoints.
#[derive(Debug)]
pub(super) enum DetailError {
    /// A source `HTTPException(404, detail)`, carrying its detail message.
    NotFound(&'static str),
    /// An unhandled dependency failure (`python_exception_handler` renders 500).
    Database(MysqlError),
}

impl From<MysqlError> for DetailError {
    fn from(error: MysqlError) -> Self {
        Self::Database(error)
    }
}

/// `get_plugin`: one published, accessible plugin projected at its latest
/// release.
pub(super) async fn get_plugin<M, R>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user_id: i64,
    user_name: &str,
    plugin_id: i64,
    device_id: Option<&str>,
) -> Result<MarketplaceItem, DetailError>
where
    M: Mysql,
    R: brz_redis::Redis,
{
    let plugin = published_plugin(mysql, redis, resolvers, user_id, plugin_id).await?;
    let release = latest_release(mysql, &plugin).await?;
    // Source `_to_marketplace_item`: `installed = self._find_installed(...)`
    // loads every installed plugin row first and selects this plugin's active
    // install (else the first seen).
    let installed_rows = UserRepository::list_installed_kinds(mysql, user_id).await?;
    let installed_by_plugin = select_installed(&installed_rows);
    let installed = installed_by_plugin.get(&plugin.id);
    // An empty request value is falsy in the source.
    let device_filter = device_id.filter(|value| !value.is_empty());
    let device_row = match (device_filter, installed) {
        (Some(device_id), Some(installed)) => {
            // `_device_installation`: `db.get(Kind, installed_id)` then the
            // canonical device rows for that kind.
            match UserRepository::find_kind_by_id(mysql, installed.kind_id).await? {
                Some(kind) => {
                    plugin_device_rows(mysql, kind.user_id, device_id, &[installed.kind_id])
                        .await?
                        .get(&installed.kind_id)
                        .cloned()
                }
                None => None,
            }
        }
        _ => None,
    };
    let grants = UserRepository::list_plugin_grants_for_plugin(mysql, plugin.id).await?;
    let owner_display_name = owner_display_name(mysql, &plugin, user_id, user_name).await?;
    let external_entity_types: HashSet<String> =
        resolvers.external_types().map(ToOwned::to_owned).collect();
    Ok(marketplace_item(MarketplaceItemInput {
        plugin: &plugin,
        release: &release,
        user_id: Some(user_id),
        device_id: device_filter,
        device_row: device_row.as_ref(),
        installed,
        owner_display_name: &owner_display_name,
        grants: &grants,
        external_entity_types: &external_entity_types,
    }))
}

/// `list_releases`: ready, scan-passed releases for an accessible plugin,
/// newest first.
pub(super) async fn list_releases<M, R>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user_id: i64,
    plugin_id: i64,
) -> Result<ReleaseListResponse, DetailError>
where
    M: Mysql,
    R: brz_redis::Redis,
{
    published_plugin(mysql, redis, resolvers, user_id, plugin_id).await?;
    let rows = UserRepository::list_releases_for_plugin(mysql, plugin_id).await?;
    Ok(ReleaseListResponse {
        items: rows.iter().map(release_item).collect(),
    })
}

/// `_published_plugin`: `db.get(Plugin, id)` with the published-status and
/// access checks, both reported as the same 404.
async fn published_plugin<M, R>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user_id: i64,
    plugin_id: i64,
) -> Result<PluginRow, DetailError>
where
    M: Mysql,
    R: brz_redis::Redis,
{
    let plugin = UserRepository::find_plugin_by_id(mysql, plugin_id)
        .await?
        .filter(|plugin| {
            plugin.status == "published"
                && matches!(
                    plugin.visibility.as_str(),
                    "personal" | "workspace" | "public"
                )
        })
        .ok_or(DetailError::NotFound("Marketplace plugin not found"))?;
    if !plugin_accessible(mysql, redis, resolvers, &plugin, user_id).await? {
        return Err(DetailError::NotFound("Marketplace plugin not found"));
    }
    Ok(plugin)
}

/// `_can_access_plugin` for one plugin. Public and owned plugins resolve
/// without a grant read; the membership context is loaded only when a
/// namespace or external-entity grant requires it.
async fn plugin_accessible<M, R>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    plugin: &PluginRow,
    user_id: i64,
) -> Result<bool, DetailError>
where
    M: Mysql,
    R: brz_redis::Redis,
{
    if plugin.visibility == "public" {
        return Ok(true);
    }
    if plugin.owner_user_id == user_id {
        return Ok(true);
    }
    // `_can_access_plugin`'s inline grant read has no `_plugin_grants` ordering.
    let grants = UserRepository::list_plugin_grants_for_plugin_unordered(mysql, plugin.id).await?;
    if grants.is_empty() {
        return Ok(plugin.visibility == "workspace");
    }
    if grants
        .iter()
        .any(|grant| grant.entity_type == "user" && grant.entity_id == user_id.to_string())
    {
        return Ok(true);
    }
    let external_entity_types: HashSet<String> =
        resolvers.external_types().map(ToOwned::to_owned).collect();
    let has_external_grant = grants
        .iter()
        .any(|grant| external_entity_types.contains(&grant.entity_type));
    if !grants.iter().any(|grant| grant.entity_type == "namespace") && !has_external_grant {
        return Ok(false);
    }
    let mut grants_by_plugin_id = HashMap::new();
    grants_by_plugin_id.insert(plugin.id, grants);
    let context = load_access_context(
        mysql,
        redis,
        resolvers,
        user_id,
        &grants_by_plugin_id,
        &external_entity_types,
    )
    .await?;
    Ok(can_access_plugin(
        plugin,
        Some(user_id),
        grants_by_plugin_id
            .get(&plugin.id)
            .map_or(&[], Vec::as_slice),
        Some(&context),
    ))
}

/// `_latest_release`: the plugin's latest release must be ready and scanned.
async fn latest_release<M>(mysql: &M, plugin: &PluginRow) -> Result<PluginReleaseRow, DetailError>
where
    M: Mysql,
{
    if plugin.latest_release_id == 0 {
        return Err(DetailError::NotFound("Plugin release not found"));
    }
    UserRepository::find_release_by_id(mysql, plugin.latest_release_id)
        .await?
        .filter(|release| release.status == "ready" && release.scan_status == "passed")
        .ok_or(DetailError::NotFound("Plugin release not found"))
}

/// `owner.user_name if owner else ""`. The source `db.get(User, owner_id)` is
/// an identity-map hit for the authenticated owner, so no extra read happens.
async fn owner_display_name<M>(
    mysql: &M,
    plugin: &PluginRow,
    user_id: i64,
    user_name: &str,
) -> Result<String, DetailError>
where
    M: Mysql,
{
    if plugin.owner_user_id == 0 {
        return Ok(String::new());
    }
    if plugin.owner_user_id == user_id {
        return Ok(user_name.to_owned());
    }
    Ok(UserRepository::find_user_by_id(mysql, plugin.owner_user_id)
        .await?
        .map(|owner| owner.user_name)
        .unwrap_or_default())
}

/// `_release_item`.
fn release_item(row: &PluginReleaseRow) -> ReleaseItem {
    ReleaseItem {
        id: row.id,
        plugin_id: row.plugin_id,
        version: row.version.clone(),
        release_notes: row.release_notes.clone(),
        checksum: format!("sha256:{}", row.sha256),
        size_bytes: row.size_bytes,
        published_at: unset_datetime(row.published_at),
    }
}

/// `unset_datetime`: the epoch sentinel maps back to API null.
fn unset_datetime(value: NaiveDateTime) -> Option<String> {
    let utc = value.and_utc();
    if utc.timestamp() == 0 && utc.timestamp_subsec_micros() == 0 {
        None
    } else {
        Some(crate::plugin_publications::iso_datetime(value))
    }
}

#[cfg(test)]
mod tests {
    use brz_json::OpaqueJson;

    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    fn epoch() -> NaiveDateTime {
        chrono::DateTime::from_timestamp(0, 0).unwrap().naive_utc()
    }

    fn release(published_at: NaiveDateTime) -> PluginReleaseRow {
        let empty = || brz_mysql::Json(OpaqueJson::from(serde_json::json!({})));
        PluginReleaseRow {
            id: 207,
            plugin_id: 69,
            version: "0.8.6".into(),
            manifest_json: empty(),
            interface_json: empty(),
            release_notes: String::new(),
            storage_key: "k".into(),
            sha256: "abc".into(),
            size_bytes: 13491,
            status: "ready".into(),
            scan_status: "passed".into(),
            scan_report_json: empty(),
            created_by_user_id: 5,
            publication_revision_id: 0,
            source_commit_sha: String::new(),
            created_at: epoch(),
            published_at,
        }
    }

    #[test]
    fn release_item_matches_the_source_projection() {
        let published = chrono::NaiveDateTime::parse_from_str(
            "2026-11-27T11:14:32.396299",
            "%Y-%m-%dT%H:%M:%S%.f",
        )
        .unwrap();
        let item = release_item(&release(published));
        assert_eq!(
            serde_json::to_value(&item).unwrap(),
            serde_json::json!({
                "id": 207,
                "pluginId": 69,
                "version": "0.8.6",
                "releaseNotes": "",
                "checksum": "sha256:abc",
                "sizeBytes": 13491,
                "publishedAt": "2026-11-27T11:14:32.396299"
            })
        );
    }

    #[test]
    fn epoch_published_at_renders_null() {
        let item = release_item(&release(epoch()));
        assert!(item.published_at.is_none());
        let whole_second =
            chrono::NaiveDateTime::parse_from_str("2026-11-26T18:41:58", "%Y-%m-%dT%H:%M:%S")
                .unwrap();
        assert_eq!(
            release_item(&release(whole_second)).published_at.as_deref(),
            Some("2026-11-26T18:41:58")
        );
    }

    /// The access check reads grants only after the public/owner short circuits.
    #[tokio::test]
    async fn owner_access_skips_the_grant_read() {
        let mysql = KindQueryCapture::default();
        let resolvers = crate::permissions::EntityResolvers::public(
            brz_mysql::MysqlService::connect_lazy("mysql://unused@127.0.0.1/unused").unwrap(),
        );
        let plugin = PluginRow {
            id: 69,
            catalog_namespace: "personal/218".into(),
            slug: "slug".into(),
            name: "name".into(),
            display_name: "Display".into(),
            summary: String::new(),
            description_md: String::new(),
            listing_type: "plugin".into(),
            source_type: "native".into(),
            source_provider: "user".into(),
            owner_user_id: 218,
            origin_plugin_id: 0,
            category: String::new(),
            keywords_json: brz_mysql::Json(OpaqueJson::from(serde_json::json!([]))),
            interface_json: brz_mysql::Json(OpaqueJson::from(serde_json::json!({}))),
            visibility: "personal".into(),
            allow_copy: false,
            status: "published".into(),
            latest_release_id: 207,
            featured_rank: 0,
            created_at: epoch(),
            updated_at: epoch(),
            published_at: epoch(),
        };
        let allowed = plugin_accessible(
            &mysql,
            None::<&brz_redis::RedisService>,
            &resolvers,
            &plugin,
            218,
        )
        .await
        .expect("access check");
        assert!(allowed);
        assert!(mysql.queries().is_empty(), "{:?}", mysql.queries());
    }
}
