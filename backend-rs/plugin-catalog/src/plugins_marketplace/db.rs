// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Database access for the marketplace plugin listing API.
//!
//! Row structs and queries mirror the SQLAlchemy models and query shapes in
//! `app/models/plugin_marketplace.py` and
//! `app/services/plugin_marketplace_service.py` of the source service.
use brz_mysql::MysqlExecutor;
use std::collections::HashMap;
use wegent_backend_persistence::sql_support::quote_sql_literal;

use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult, MysqlRow};

pub use brz_mysql::Mysql as MysqlCapability;
use chrono::NaiveDateTime;

use brz_json::OpaqueJson;

/// One `users` row, as used by marketplace listing and authentication.
///
/// The projection mirrors the source SQLAlchemy `db.query(User)` column list
/// exactly (all mapped columns, aliased `<table>_<column>`), so the
/// statement matches the recorded exchange for replay. Only `id`,
/// `user_name` and `is_active` are consumed here.
#[derive(Debug, FromMysqlRow)]
pub struct UserRow {
    #[mysql(rename = "users_id")]
    pub id: i64,
    #[mysql(rename = "users_user_name")]
    pub user_name: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_password_hash")]
    pub password_hash: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_email")]
    pub email: Option<String>,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_git_info")]
    pub git_info: Json<OpaqueJson>,
    #[mysql(rename = "users_is_active")]
    pub is_active: bool,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_role")]
    pub role: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_auth_source")]
    pub auth_source: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_preferences")]
    pub preferences: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_created_at")]
    pub created_at: NaiveDateTime,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_updated_at")]
    pub updated_at: NaiveDateTime,
}

/// One `plugins` row.
#[derive(Debug, Clone, FromMysqlRow)]
pub struct PluginRow {
    #[mysql(rename = "plugins_id")]
    pub id: i64,
    #[mysql(rename = "plugins_catalog_namespace")]
    pub catalog_namespace: String,
    #[mysql(rename = "plugins_slug")]
    #[allow(dead_code)]
    pub slug: String,
    #[mysql(rename = "plugins_name")]
    pub name: String,
    #[mysql(rename = "plugins_display_name")]
    pub display_name: String,
    #[mysql(rename = "plugins_summary")]
    pub summary: String,
    #[mysql(rename = "plugins_description_md")]
    pub description_md: String,
    #[mysql(rename = "plugins_listing_type")]
    pub listing_type: String,
    #[mysql(rename = "plugins_source_type")]
    pub source_type: String,
    #[mysql(rename = "plugins_source_provider")]
    pub source_provider: String,
    #[mysql(rename = "plugins_owner_user_id")]
    pub owner_user_id: i64,
    #[mysql(rename = "plugins_origin_plugin_id")]
    pub origin_plugin_id: i64,
    #[mysql(rename = "plugins_category")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub category: String,
    #[mysql(rename = "plugins_keywords_json")]
    pub keywords_json: Json<OpaqueJson>,
    #[mysql(rename = "plugins_interface_json")]
    pub interface_json: Json<OpaqueJson>,
    #[mysql(rename = "plugins_visibility")]
    pub visibility: String,
    #[mysql(rename = "plugins_allow_copy")]
    pub allow_copy: bool,
    #[mysql(rename = "plugins_status")]
    #[allow(dead_code)]
    pub status: String,
    #[mysql(rename = "plugins_latest_release_id")]
    pub latest_release_id: i64,
    #[mysql(rename = "plugins_featured_rank")]
    pub featured_rank: i64,
    #[mysql(rename = "plugins_created_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub created_at: NaiveDateTime,
    #[mysql(rename = "plugins_updated_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub updated_at: NaiveDateTime,
    #[mysql(rename = "plugins_published_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub published_at: NaiveDateTime,
}

/// One `plugin_releases` row.
#[derive(Debug, Clone, FromMysqlRow)]
pub struct PluginReleaseRow {
    #[mysql(rename = "plugin_releases_id")]
    pub id: i64,
    #[mysql(rename = "plugin_releases_plugin_id")]
    #[allow(dead_code)]
    pub plugin_id: i64,
    #[mysql(rename = "plugin_releases_version")]
    pub version: String,
    #[mysql(rename = "plugin_releases_manifest_json")]
    pub manifest_json: Json<OpaqueJson>,
    #[mysql(rename = "plugin_releases_interface_json")]
    pub interface_json: Json<OpaqueJson>,
    #[mysql(rename = "plugin_releases_release_notes")]
    #[allow(dead_code)]
    pub release_notes: String,
    #[mysql(rename = "plugin_releases_storage_key")]
    #[allow(dead_code)]
    pub storage_key: String,
    #[mysql(rename = "plugin_releases_sha256")]
    pub sha256: String,
    #[mysql(rename = "plugin_releases_size_bytes")]
    #[allow(dead_code)]
    pub size_bytes: i64,
    #[mysql(rename = "plugin_releases_status")]
    #[allow(dead_code)]
    pub status: String,
    #[mysql(rename = "plugin_releases_scan_status")]
    #[allow(dead_code)]
    pub scan_status: String,
    #[mysql(rename = "plugin_releases_scan_report_json")]
    pub scan_report_json: Json<OpaqueJson>,
    #[mysql(rename = "plugin_releases_created_by_user_id")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub created_by_user_id: i64,
    #[mysql(rename = "plugin_releases_publication_revision_id")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub publication_revision_id: i64,
    #[mysql(rename = "plugin_releases_source_commit_sha")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub source_commit_sha: String,
    #[mysql(rename = "plugin_releases_created_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub created_at: NaiveDateTime,
    #[mysql(rename = "plugin_releases_published_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub published_at: NaiveDateTime,
}

/// One installed-plugin `kinds` row.
#[derive(Debug, FromMysqlRow)]
pub struct InstalledKindRow {
    #[mysql(rename = "kinds_id")]
    pub id: i64,
    #[mysql(rename = "kinds_user_id")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub user_id: i64,
    #[mysql(rename = "kinds_kind")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub kind: String,
    #[mysql(rename = "kinds_name")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub name: String,
    #[mysql(rename = "kinds_namespace")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub namespace: String,
    #[mysql(rename = "kinds_json")]
    pub json: Json<OpaqueJson>,
    #[mysql(rename = "kinds_is_active")]
    pub is_active: bool,
    #[mysql(rename = "kinds_created_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub created_at: NaiveDateTime,
    #[mysql(rename = "kinds_updated_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub updated_at: NaiveDateTime,
}

/// One `resource_members` row describing a plugin grant.
///
/// The projection mirrors the source SQLAlchemy `db.query(ResourceMember)`
/// column list exactly; only `resource_id`, `entity_type` and `entity_id` are
/// consumed by the marketplace access checks.
#[derive(Debug, Clone, FromMysqlRow)]
pub struct ResourceMemberRow {
    #[mysql(rename = "resource_members_id")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub id: i64,
    #[mysql(rename = "resource_members_resource_type")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub resource_type: String,
    #[mysql(rename = "resource_members_resource_id")]
    pub resource_id: i64,
    #[mysql(rename = "resource_members_entity_type")]
    pub entity_type: String,
    #[mysql(rename = "resource_members_entity_id")]
    pub entity_id: String,
    #[mysql(rename = "resource_members_entity_display_name")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub entity_display_name: String,
    #[mysql(rename = "resource_members_user_id")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub user_id: i64,
    #[mysql(rename = "resource_members_role")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub role: String,
    #[mysql(rename = "resource_members_status")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub status: String,
    #[mysql(rename = "resource_members_invited_by_user_id")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub invited_by_user_id: i64,
    #[mysql(rename = "resource_members_share_link_id")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub share_link_id: i64,
    #[mysql(rename = "resource_members_reviewed_by_user_id")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub reviewed_by_user_id: i64,
    #[mysql(rename = "resource_members_reviewed_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub reviewed_at: NaiveDateTime,
    #[mysql(rename = "resource_members_copied_resource_id")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub copied_resource_id: i64,
    #[mysql(rename = "resource_members_requested_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub requested_at: NaiveDateTime,
    #[mysql(rename = "resource_members_created_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub created_at: NaiveDateTime,
    #[mysql(rename = "resource_members_updated_at")]
    #[allow(dead_code, reason = "selected to match the source column list")]
    pub updated_at: NaiveDateTime,
}

/// One active `namespace` row.
#[derive(Debug, FromMysqlRow)]
pub struct NamespaceRow {
    #[mysql(rename = "namespace_id")]
    pub id: i64,
    #[mysql(rename = "namespace_name")]
    pub name: String,
}

/// One `plugin_device_installations` row.
#[derive(Debug, Clone, FromMysqlRow)]
pub struct DeviceInstallationRow {
    #[mysql(rename = "plugin_device_installations_id")]
    #[allow(dead_code)]
    pub id: i64,
    #[mysql(rename = "plugin_device_installations_installed_kind_id")]
    pub installed_kind_id: i64,
    #[mysql(rename = "plugin_device_installations_user_id")]
    pub user_id: i64,
    #[mysql(rename = "plugin_device_installations_device_id")]
    pub device_id: String,
    #[mysql(rename = "plugin_device_installations_desired_release_id")]
    pub desired_release_id: i64,
    #[mysql(rename = "plugin_device_installations_actual_release_id")]
    pub actual_release_id: i64,
    #[mysql(rename = "plugin_device_installations_state")]
    pub state: String,
    #[mysql(rename = "plugin_device_installations_error_code")]
    pub error_code: String,
    #[mysql(rename = "plugin_device_installations_error_message")]
    pub error_message: String,
    #[mysql(rename = "plugin_device_installations_attempt_count")]
    pub attempt_count: i64,
    #[mysql(rename = "plugin_device_installations_last_sync_at")]
    pub last_sync_at: NaiveDateTime,
    #[mysql(rename = "plugin_device_installations_updated_at")]
    pub updated_at: NaiveDateTime,
}

impl wegent_plugin_store::DeviceRow for DeviceInstallationRow {
    fn user_id(&self) -> i64 {
        self.user_id
    }

    fn device_id(&self) -> &str {
        &self.device_id
    }

    fn installed_kind_id(&self) -> i64 {
        self.installed_kind_id
    }

    fn last_sync_at(&self) -> NaiveDateTime {
        self.last_sync_at
    }

    fn updated_at(&self) -> NaiveDateTime {
        self.updated_at
    }
}

pub(super) const USER_COLUMNS: &str = "users.id AS users_id, users.user_name AS users_user_name, \
     users.password_hash AS users_password_hash, users.email AS users_email, \
     users.git_info AS users_git_info, users.is_active AS users_is_active, users.`role` AS \
     users_role, users.auth_source AS users_auth_source, users.preferences AS \
     users_preferences, users.created_at AS users_created_at, users.updated_at AS \
     users_updated_at";
macro_rules! plugin_columns {
    ($interface:literal) => {
        concat!(
            "plugins.id AS plugins_id, plugins.catalog_namespace AS \
     plugins_catalog_namespace, plugins.slug AS plugins_slug, plugins.name AS plugins_name, \
     plugins.display_name AS plugins_display_name, plugins.summary AS plugins_summary, \
     plugins.description_md AS plugins_description_md, plugins.listing_type AS \
     plugins_listing_type, plugins.source_type AS plugins_source_type, plugins.source_provider \
     AS plugins_source_provider, plugins.owner_user_id AS plugins_owner_user_id, \
     plugins.origin_plugin_id AS plugins_origin_plugin_id, plugins.category AS \
     plugins_category, plugins.keywords_json AS plugins_keywords_json, \
     ",
            $interface,
            " AS plugins_interface_json, plugins.visibility AS \
     plugins_visibility, plugins.allow_copy AS plugins_allow_copy, plugins.status AS \
     plugins_status, plugins.latest_release_id AS plugins_latest_release_id, \
     plugins.featured_rank AS plugins_featured_rank, plugins.created_at AS \
     plugins_created_at, plugins.updated_at AS plugins_updated_at, plugins.published_at AS \
     plugins_published_at"
        )
    };
}
pub const PLUGIN_COLUMNS: &str = plugin_columns!("plugins.interface_json");

// Match interface_object: a nonempty release object takes precedence. Only
// transfer the selected document, including when both contain embedded icons.
const LIST_COLUMNS: &str = plugin_columns!(
    "CASE WHEN JSON_TYPE(r.interface_json) = 'OBJECT' AND JSON_LENGTH(r.interface_json) > 0 \
     THEN r.interface_json ELSE plugins.interface_json END"
);

pub(super) struct ListingRow {
    pub plugin: PluginRow,
    pub owner_name: String,
    pub version: String,
    pub manifest: Json<OpaqueJson>,
    pub sha256: String,
    pub scan_report: Json<OpaqueJson>,
}

impl FromMysqlRow for ListingRow {
    fn from_mysql_row(row: MysqlRow) -> MysqlResult<Self> {
        Ok(Self {
            owner_name: row.get("owner_name")?.unwrap_or_default(),
            version: row.get_required("version")?,
            manifest: row.get_required("manifest_json")?,
            sha256: row.get_required("sha256")?,
            scan_report: row.get_required("scan_report_json")?,
            plugin: PluginRow::from_mysql_row(row)?,
        })
    }
}

pub const RELEASE_COLUMNS: &str = "plugin_releases.id AS plugin_releases_id, \
     plugin_releases.plugin_id AS plugin_releases_plugin_id, plugin_releases.version AS \
     plugin_releases_version, plugin_releases.manifest_json AS plugin_releases_manifest_json, \
     plugin_releases.interface_json AS plugin_releases_interface_json, \
     plugin_releases.release_notes AS plugin_releases_release_notes, \
     plugin_releases.storage_key AS plugin_releases_storage_key, plugin_releases.sha256 AS \
     plugin_releases_sha256, plugin_releases.size_bytes AS plugin_releases_size_bytes, \
     plugin_releases.status AS plugin_releases_status, plugin_releases.scan_status AS \
     plugin_releases_scan_status, plugin_releases.scan_report_json AS \
     plugin_releases_scan_report_json, plugin_releases.created_by_user_id AS \
     plugin_releases_created_by_user_id, plugin_releases.publication_revision_id AS \
     plugin_releases_publication_revision_id, plugin_releases.source_commit_sha AS \
     plugin_releases_source_commit_sha, plugin_releases.created_at AS \
     plugin_releases_created_at, plugin_releases.published_at AS plugin_releases_published_at";
/// Canonical decimal ID for InstalledPlugin rows, including legacy aliases.
/// Never match a stale source reference when the installation has a primary ID.
pub const INSTALLED_PLUGIN_ID: &str = "TRIM(LEADING '0' FROM COALESCE(NULLIF(NULLIF(JSON_UNQUOTE(NULLIF(JSON_EXTRACT(json, \
     '$.spec.pluginId'),CAST('0' AS JSON))),'null'),''), JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.source.catalogItemId'))))";

pub const KIND_COLUMNS: &str = "kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
     kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, kinds.created_at AS \
     kinds_created_at, kinds.updated_at AS kinds_updated_at";
pub const GRANT_COLUMNS: &str = "resource_members.id AS resource_members_id, \
     resource_members.resource_type AS resource_members_resource_type, \
     resource_members.resource_id AS resource_members_resource_id, \
     resource_members.entity_type AS resource_members_entity_type, resource_members.entity_id \
     AS resource_members_entity_id, resource_members.entity_display_name AS \
     resource_members_entity_display_name, resource_members.user_id AS \
     resource_members_user_id, resource_members.`role` AS resource_members_role, \
     resource_members.status AS resource_members_status, resource_members.invited_by_user_id \
     AS resource_members_invited_by_user_id, resource_members.share_link_id AS \
     resource_members_share_link_id, resource_members.reviewed_by_user_id AS \
     resource_members_reviewed_by_user_id, resource_members.reviewed_at AS \
     resource_members_reviewed_at, resource_members.copied_resource_id AS \
     resource_members_copied_resource_id, resource_members.requested_at AS \
     resource_members_requested_at, resource_members.created_at AS \
     resource_members_created_at, resource_members.updated_at AS resource_members_updated_at";
const NAMESPACE_COLUMNS: &str = "namespace.id AS namespace_id, namespace.name AS namespace_name";

/// `list_user_namespaces`: the source's PyMySQL driver inlines the string
/// `entity_id` predicate, so the statement stays one text `COM_QUERY` with no
/// `COM_STMT_PREPARE`.
fn namespace_membership_statement(user_id: i64) -> String {
    let entity_id = quote_sql_literal(&user_id.to_string());
    format!(
        "SELECT {NAMESPACE_COLUMNS} FROM namespace INNER JOIN resource_members ON \
         resource_members.resource_type = 'Namespace' AND \
         resource_members.resource_id = namespace.id WHERE \
         resource_members.entity_type = 'user' AND resource_members.entity_id = {entity_id} \
         AND resource_members.status IN ('approved', 'APPROVED') AND \
         namespace.is_active IS true"
    )
}

/// `list_namespaces_by_ids`: the source's PyMySQL driver inlines the integer
/// ids, so the statement stays one text `COM_QUERY` with no placeholders.
fn namespaces_by_ids_statement(ids: &[i64]) -> String {
    let id_list = ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "SELECT {NAMESPACE_COLUMNS} FROM namespace WHERE namespace.id IN \
         ({id_list}) AND namespace.is_active IS true"
    )
}

pub const DEVICE_COLUMNS: &str = "plugin_device_installations.id AS \
     plugin_device_installations_id, plugin_device_installations.installed_kind_id AS \
     plugin_device_installations_installed_kind_id, plugin_device_installations.user_id AS \
     plugin_device_installations_user_id, plugin_device_installations.device_id AS \
     plugin_device_installations_device_id, plugin_device_installations.desired_release_id AS \
     plugin_device_installations_desired_release_id, plugin_device_installations.actual_release_id \
     AS plugin_device_installations_actual_release_id, plugin_device_installations.state AS \
     plugin_device_installations_state, plugin_device_installations.error_code AS \
     plugin_device_installations_error_code, plugin_device_installations.error_message AS \
     plugin_device_installations_error_message, plugin_device_installations.attempt_count AS \
     plugin_device_installations_attempt_count, plugin_device_installations.last_sync_at AS \
     plugin_device_installations_last_sync_at, plugin_device_installations.updated_at AS \
     plugin_device_installations_updated_at";

/// `resource_members` single-plugin grant read. `_plugin_grants` orders the
/// rows; `_can_access_plugin`'s inline read does not.
fn plugin_grants_statement(plugin_id: i64, ordered: bool) -> String {
    let ordering = if ordered {
        " ORDER BY resource_members.entity_type, resource_members.entity_display_name"
    } else {
        ""
    };
    format!(
        "SELECT {GRANT_COLUMNS} \nFROM resource_members \nWHERE \
         resource_members.resource_type IN ('Plugin', 'PLUGIN') AND \
         resource_members.resource_id = {plugin_id} AND resource_members.status IN \
         ('approved', 'APPROVED'){ordering}"
    )
}

/// Query helpers for the marketplace listing.
pub struct UserRepository;

/// Build the process-lifetime MySQL service from the source URL.
///
/// Mirrors the source engine: pool size 10 plus 20 overflow (30 total), 30 s
/// acquire timeout, one-hour recycle, utf8mb4 charset, +08:00 session
/// timezone.
impl UserRepository {
    /// Look up one active-capable user by username.
    pub async fn find_by_username<M>(mysql: &M, username: &str) -> MysqlResult<Option<UserRow>>
    where
        M: Mysql,
    {
        mysql
            .fetch_optional(crate::auth::user_by_name_text_query(username), ())
            .await
    }

    pub(super) async fn list_published_plugins(
        mysql: &impl Mysql,
        owned: Option<(i64, &str)>,
    ) -> MysqlResult<Vec<ListingRow>> {
        let sql = format!(
            "SELECT {LIST_COLUMNS}, u.user_name AS owner_name, r.version, r.manifest_json, \
             r.sha256, r.scan_report_json FROM plugins \
             JOIN plugin_releases r ON r.id = plugins.latest_release_id \
             LEFT JOIN users u ON u.id = plugins.owner_user_id AND plugins.owner_user_id <> 0 \
             WHERE plugins.status = 'published' AND plugins.latest_release_id <> 0 \
             AND r.status = 'ready' AND r.scan_status = 'passed'"
        );
        if let Some((owner, slug)) = owned {
            return mysql
                .fetch_all(
                    format!(
                        "{sql} AND plugins.catalog_namespace=? AND plugins.slug=? \
                         AND plugins.owner_user_id=? AND plugins.visibility='personal'"
                    ),
                    (format!("personal/{owner}"), slug, owner),
                )
                .await;
        }
        mysql.fetch_all(
            format!("{sql} AND plugins.visibility IN ('personal', 'workspace', 'public') \
                     ORDER BY plugins.featured_rank = 0, plugins.featured_rank DESC, plugins.id DESC"),
            (),
        ).await
    }

    /// `db.get(Plugin, plugin_id)`: one plugin by primary key, unfiltered.
    pub async fn find_plugin_by_id<M>(mysql: &M, plugin_id: i64) -> MysqlResult<Option<PluginRow>>
    where
        M: Mysql,
    {
        mysql
            .fetch_optional(
                format!("SELECT {PLUGIN_COLUMNS} \nFROM plugins \nWHERE plugins.id = {plugin_id}"),
                (),
            )
            .await
    }

    /// `db.get(PluginRelease, release_id)`.
    pub async fn find_release_by_id<M>(
        mysql: &M,
        release_id: i64,
    ) -> MysqlResult<Option<PluginReleaseRow>>
    where
        M: Mysql,
    {
        mysql
            .fetch_optional(
                format!(
                    "SELECT {RELEASE_COLUMNS} \nFROM plugin_releases \nWHERE plugin_releases.id = {release_id}"
                ),
                (),
            )
            .await
    }

    /// `db.get(User, user_id)`: one user by primary key.
    pub async fn find_user_by_id<M>(mysql: &M, user_id: i64) -> MysqlResult<Option<UserRow>>
    where
        M: Mysql,
    {
        mysql
            .fetch_optional(
                format!("SELECT {USER_COLUMNS} FROM users WHERE users.id = ?"),
                (user_id,),
            )
            .await
    }

    /// `_plugin_grants`: single-plugin approved grants (`resource_id == id`),
    /// ordered by entity type and display name.
    pub async fn list_plugin_grants_for_plugin<M>(
        mysql: &M,
        plugin_id: i64,
    ) -> MysqlResult<Vec<ResourceMemberRow>>
    where
        M: Mysql,
    {
        mysql
            .fetch_all(plugin_grants_statement(plugin_id, true), ())
            .await
    }

    /// `_can_access_plugin`'s inline grant read: the same filters without the
    /// `_plugin_grants` ordering.
    pub async fn list_plugin_grants_for_plugin_unordered<M>(
        mysql: &M,
        plugin_id: i64,
    ) -> MysqlResult<Vec<ResourceMemberRow>>
    where
        M: Mysql,
    {
        mysql
            .fetch_all(plugin_grants_statement(plugin_id, false), ())
            .await
    }

    /// `list_releases`: ready, scan-passed releases newest first.
    pub async fn list_releases_for_plugin<M>(
        mysql: &M,
        plugin_id: i64,
    ) -> MysqlResult<Vec<PluginReleaseRow>>
    where
        M: Mysql,
    {
        mysql
            .fetch_all(
                format!(
                    "SELECT {RELEASE_COLUMNS} \nFROM plugin_releases \nWHERE \
                     plugin_releases.plugin_id = {plugin_id} AND plugin_releases.status = 'ready' AND \
                     plugin_releases.scan_status = 'passed' ORDER BY \
                     plugin_releases.published_at DESC, plugin_releases.id DESC"
                ),
                (),
            )
            .await
    }

    /// Load installed-plugin kinds rows for one user.
    pub async fn list_installed_kinds<M>(
        mysql: &M,
        user_id: i64,
    ) -> MysqlResult<Vec<InstalledKindRow>>
    where
        M: Mysql,
    {
        Self::installed_kinds(mysql, user_id, None).await
    }

    pub async fn installed_kinds<M: Mysql>(
        mysql: &M,
        user_id: i64,
        plugin: Option<i64>,
    ) -> MysqlResult<Vec<InstalledKindRow>> {
        let mut sql = format!(
            "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.user_id = {user_id} AND kinds.kind = \
             'InstalledPlugin' AND kinds.namespace = 'default'"
        );
        if let Some(id) = plugin {
            sql.push_str(&format!(" AND {INSTALLED_PLUGIN_ID}=?"));
            return mysql.fetch_all(sql, (id.to_string(),)).await;
        }
        mysql.fetch_all(sql, ()).await
    }

    /// `_device_installation`'s `db.get(Kind, installed_kind_id)`.
    pub async fn find_kind_by_id<M>(
        mysql: &M,
        kind_id: i64,
    ) -> MysqlResult<Option<InstalledKindRow>>
    where
        M: Mysql,
    {
        mysql
            .fetch_optional(
                format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = ?"),
                (kind_id,),
            )
            .await
    }

    /// Load approved plugin grants grouped by plugin ID.
    pub async fn list_plugin_grants<M>(
        mut mysql: &M,
        plugin_ids: &[i64],
    ) -> MysqlResult<HashMap<i64, Vec<ResourceMemberRow>>>
    where
        M: Mysql,
    {
        Self::list_plugin_grants_on(&mut mysql, plugin_ids).await
    }

    pub async fn list_plugin_grants_on<Q>(
        mysql: &mut Q,
        plugin_ids: &[i64],
    ) -> MysqlResult<HashMap<i64, Vec<ResourceMemberRow>>>
    where
        Q: MysqlExecutor,
    {
        if plugin_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let placeholders = vec!["?"; plugin_ids.len()].join(", ");
        let rows: Vec<ResourceMemberRow> = mysql
            .fetch_all(
                format!(
                    "SELECT {GRANT_COLUMNS} FROM resource_members WHERE \
                     resource_members.resource_type IN ('Plugin', 'PLUGIN') AND \
                     resource_members.resource_id IN ({placeholders}) AND \
                     resource_members.status IN ('approved', 'APPROVED') ORDER BY \
                     resource_members.entity_type, resource_members.entity_display_name"
                ),
                plugin_ids.to_vec(),
            )
            .await?;
        let mut grouped: HashMap<i64, Vec<ResourceMemberRow>> = HashMap::new();
        for row in rows {
            grouped.entry(row.resource_id).or_default().push(row);
        }
        Ok(grouped)
    }

    /// Load the namespaces the user holds approved membership in.
    pub async fn list_user_namespaces<M>(
        mut mysql: &M,
        user_id: i64,
    ) -> MysqlResult<Vec<NamespaceRow>>
    where
        M: Mysql,
    {
        Self::list_user_namespaces_on(&mut mysql, user_id).await
    }

    pub async fn list_user_namespaces_on<Q>(
        mysql: &mut Q,
        user_id: i64,
    ) -> MysqlResult<Vec<NamespaceRow>>
    where
        Q: MysqlExecutor,
    {
        mysql
            .fetch_all(namespace_membership_statement(user_id), ())
            .await
    }

    /// Load active namespace rows for the given IDs.
    pub async fn list_namespaces_by_ids<M>(
        mut mysql: &M,
        ids: &[i64],
    ) -> MysqlResult<Vec<NamespaceRow>>
    where
        M: Mysql,
    {
        Self::list_namespaces_by_ids_on(&mut mysql, ids).await
    }

    pub async fn list_namespaces_by_ids_on<Q>(
        mysql: &mut Q,
        ids: &[i64],
    ) -> MysqlResult<Vec<NamespaceRow>>
    where
        Q: MysqlExecutor,
    {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        mysql.fetch_all(namespaces_by_ids_statement(ids), ()).await
    }

    /// Load all device installations owned by one user.
    ///
    /// Source `plugin_device_rows`: `WHERE user_id = ?`, then the caller
    /// coalesces rows and filters by the canonical device id resolved from the
    /// requested device. The full labeled column list matches the recorded
    /// SQLAlchemy exchange.
    pub async fn list_device_installations_by_user<M>(
        mysql: &M,
        user_id: i64,
    ) -> MysqlResult<Vec<DeviceInstallationRow>>
    where
        M: Mysql,
    {
        mysql
            .fetch_all(
                format!(
                    "SELECT {DEVICE_COLUMNS} FROM plugin_device_installations WHERE \
                     plugin_device_installations.user_id = ?"
                ),
                (user_id,),
            )
            .await
    }
}

/// Read every requested release state on the caller's existing pool or transaction.
pub async fn list_release_rows_by_ids_on<Q: MysqlExecutor>(
    query: &mut Q,
    ids: &[i64],
) -> MysqlResult<Vec<PluginReleaseRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(", ");
    query.fetch_all(format!(
        "SELECT {RELEASE_COLUMNS} FROM plugin_releases WHERE plugin_releases.id IN ({placeholders})"
    ), ids.to_vec()).await
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn marketplace_detail_and_releases_use_text_queries() {
        use super::UserRepository as Repo;
        let db = crate::sql_test_support::KindQueryCapture::default();
        Repo::find_plugin_by_id(&db, 17).await.unwrap();
        Repo::find_release_by_id(&db, 29).await.unwrap();
        Repo::list_installed_kinds(&db, 35).await.unwrap();
        Repo::list_plugin_grants_for_plugin(&db, 17).await.unwrap();
        Repo::list_releases_for_plugin(&db, 17).await.unwrap();
        let queries = db.queries();
        assert_eq!(queries.len(), 5);
        for (query, expected) in queries.iter().zip([
            "plugins.id = 17",
            "plugin_releases.id = 29",
            "kinds.user_id = 35",
            "resource_members.resource_id = 17",
            "plugin_releases.plugin_id = 17",
        ]) {
            assert_eq!(query.args, 0);
            assert!(query.sql.contains(expected));
            assert!(!query.sql.contains('?'));
        }
    }

    use super::{namespace_membership_statement, namespaces_by_ids_statement};

    /// The source's PyMySQL driver inlines the string `entity_id` predicate,
    /// so the membership read is one text `COM_QUERY` with no placeholder.
    #[test]
    fn namespace_membership_inlines_the_user_entity_id() {
        let sql = namespace_membership_statement(2);
        assert!(!sql.contains('?'), "{sql}");
        assert!(sql.contains("resource_members.entity_id = '2'"), "{sql}");
        assert!(sql.ends_with("namespace.is_active IS true"), "{sql}");
    }

    /// The id list is inlined as decimal literals, not `?` placeholders.
    #[test]
    fn namespaces_by_ids_inlines_the_integer_ids() {
        let sql = namespaces_by_ids_statement(&[277]);
        assert!(!sql.contains('?'), "{sql}");
        assert!(sql.contains("namespace.id IN (277)"), "{sql}");

        let sql = namespaces_by_ids_statement(&[277, 480]);
        assert!(!sql.contains('?'), "{sql}");
        assert!(sql.contains("namespace.id IN (277, 480)"), "{sql}");
    }

    /// `_plugin_grants` orders the rows; `_can_access_plugin`'s inline read
    /// keeps the same filters without an ordering.
    #[test]
    fn plugin_grant_statements_differ_only_by_ordering() {
        let ordered = super::plugin_grants_statement(42, true);
        let unordered = super::plugin_grants_statement(42, false);
        assert!(
            ordered.contains("ORDER BY resource_members.entity_type"),
            "{ordered}"
        );
        assert!(!unordered.contains("ORDER BY"), "{unordered}");
        assert!(
            unordered.contains("resource_members.resource_id = 42"),
            "{unordered}"
        );
        assert!(unordered.contains("IN ('Plugin', 'PLUGIN')"), "{unordered}");
        assert!(
            unordered.contains("IN ('approved', 'APPROVED')"),
            "{unordered}"
        );
    }
}
