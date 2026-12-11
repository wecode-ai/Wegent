// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Database access for the connector-apps projection API.
//!
//! Row structs and queries mirror the SQLAlchemy models and query shapes in
//! `shared/models/db/kind.py`, `shared/models/db/user.py`,
//! `app/services/connector_apps.py`, and `app/core/security.py` of the source
//! service. The column lists and alias naming follow the source ORM so the
//! statements sent to MySQL match the source query shapes.
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use chrono::NaiveDateTime;

/// One `users` row as selected by source authentication
/// (`app/core/security.py::get_current_user`).
///
/// Columns beyond `users_is_active` are decoded to keep the selected column
/// list identical to the source query; only the fields the endpoint reads are
/// used, and the rest carry `#[allow(dead_code)]`.
#[derive(Debug, FromMysqlRow)]
pub struct UserRow {
    #[allow(dead_code)]
    pub users_id: i64,
    #[allow(dead_code)]
    pub users_user_name: String,
    #[allow(dead_code)]
    #[mysql(rename = "users_password_hash")]
    pub users_password_hash: String,
    #[allow(dead_code)]
    pub users_email: Option<String>,
    #[allow(dead_code)]
    pub users_git_info: Option<Json<brz_json::OpaqueJson>>,
    pub users_is_active: bool,
    pub users_role: String,
    #[allow(dead_code)]
    pub users_auth_source: String,
    #[allow(dead_code)]
    pub users_preferences: String,
    #[allow(dead_code)]
    pub users_created_at: NaiveDateTime,
    #[allow(dead_code)]
    pub users_updated_at: NaiveDateTime,
}

/// One active `kinds` row (`shared/models/db/kind.py`).
#[derive(Debug, FromMysqlRow)]
pub struct KindRow {
    pub kinds_id: i64,
    #[allow(dead_code)]
    pub kinds_user_id: i64,
    #[allow(dead_code)]
    pub kinds_kind: String,
    pub kinds_name: String,
    #[allow(dead_code)]
    pub kinds_namespace: String,
    pub kinds_json: Json<brz_json::OpaqueJson>,
    #[allow(dead_code)]
    pub kinds_is_active: bool,
    #[allow(dead_code)]
    pub kinds_created_at: NaiveDateTime,
    #[allow(dead_code)]
    pub kinds_updated_at: NaiveDateTime,
}

/// Load one user by username, mirroring `get_current_user`'s `first()` lookup.
pub async fn find_user_by_name<M>(mysql: &M, user_name: &str) -> MysqlResult<Option<UserRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            "SELECT users.id AS users_id, users.user_name AS users_user_name, \
             users.password_hash AS users_password_hash, users.email AS users_email, \
             users.git_info AS users_git_info, users.is_active AS users_is_active, \
             users.`role` AS users_role, users.auth_source AS users_auth_source, \
             users.preferences AS users_preferences, users.created_at AS users_created_at, \
             users.updated_at AS users_updated_at \
             FROM users \
             WHERE users.user_name = ? \
             LIMIT 1",
            (user_name,),
        )
        .await
}

/// Read a dynamic grant only while its binding belongs to the current app epoch.
pub(crate) async fn find_bound_app_connection<M: Mysql>(
    mysql: &M,
    slug: &str,
    user_id: i64,
    app: Option<(i64, &str)>,
) -> MysqlResult<Option<KindRow>> {
    find_app_connection(mysql, slug, user_id, app, false).await
}

pub(crate) async fn find_app_connection<M: Mysql>(
    mysql: &M,
    slug: &str,
    user_id: i64,
    app: Option<(i64, &str)>,
    allow_legacy_access: bool,
) -> MysqlResult<Option<KindRow>> {
    let (app_id, resource) = match app {
        Some((id, resource)) => (Some(id), Some(resource)),
        None => (None, None),
    };
    mysql
        .fetch_optional(
            format!("SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
             kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
             kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
             kinds.updated_at AS kinds_updated_at \
             FROM kinds WHERE kinds.kind = 'ConnectorConnection' AND kinds.namespace = 'system' \
             AND kinds.name = ? AND kinds.user_id = ? AND kinds.is_active = 1 \
             AND EXISTS (SELECT 1 FROM kinds AS app \
                 WHERE app.name = kinds.name AND app.id = COALESCE(?, app.id) \
                 AND BINARY COALESCE(?, JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.mcpUrl'))) \
                     = BINARY JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.mcpUrl')) \
                 AND {ACTIVE_OAUTH_APP} \
                 AND ((? AND {LEGACY_ACCESS}) OR EXISTS (SELECT 1 FROM kinds AS registration \
                 WHERE registration.id = CASE \
                   WHEN JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.oauthRegistrationId')) = 'INTEGER' \
                   THEN CAST(JSON_EXTRACT(kinds.json, '$.spec.oauthRegistrationId') AS SIGNED) END \
                 AND {REGISTRATION_BINDING}))) LIMIT 1"),
            (slug, user_id, app_id, resource, allow_legacy_access),
        )
        .await
}

/// Active grants for one user, fetched together for execution availability.
pub(crate) async fn list_connector_connections<M: Mysql>(
    mysql: &M,
    user_id: i64,
    slugs: Vec<&str>,
) -> MysqlResult<Vec<KindRow>> {
    if slugs.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; slugs.len()].join(",");
    let user_id = user_id.to_string();
    let args: Vec<_> = std::iter::once(user_id.as_str()).chain(slugs).collect();
    mysql
        .fetch_all(
            format!(
                "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
             kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
             kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
             kinds.updated_at AS kinds_updated_at \
             FROM kinds \
             WHERE kinds.user_id = CAST(? AS SIGNED) AND kinds.kind = 'ConnectorConnection' \
             AND kinds.namespace = 'system' AND kinds.is_active = 1 \
             AND kinds.name IN ({placeholders}) ORDER BY kinds.id"
            ),
            args,
        )
        .await
}

#[derive(FromMysqlRow)]
pub(crate) struct OAuthRegistration {
    pub client_encrypted: String,
}

const ACTIVE_OAUTH_APP: &str = "app.kind = 'ConnectorApp' AND app.namespace = 'system' \
    AND app.user_id = 0 AND app.is_active = 1 \
    AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.enabled')), 'true') = 'true' \
    AND JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.authType')) = 'oauth2'";

const LEGACY_ACCESS: &str = "COALESCE(JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.oauthRegistrationId')), 'NULL') = 'NULL' \
    AND (COALESCE(JSON_TYPE(JSON_EXTRACT(app.json, '$.spec.oauthClientEpoch')), 'NULL') = 'NULL' \
         OR JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEpoch')) = '') \
    AND JSON_TYPE(JSON_EXTRACT(app.json, '$.spec.oauthClientEncrypted')) = 'STRING' \
    AND JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEncrypted')) <> ''";

const REGISTRATION_BINDING: &str = "registration.kind = 'ConnectorOAuthRegistration' \
    AND registration.namespace = 'system' AND registration.user_id = 0 AND registration.is_active = 1 \
    AND JSON_TYPE(JSON_EXTRACT(registration.json, '$.spec.appId')) = 'INTEGER' \
    AND JSON_EXTRACT(registration.json, '$.spec.appId') = CAST(app.id AS JSON) \
    AND JSON_TYPE(JSON_EXTRACT(registration.json, '$.spec.epoch')) = 'STRING' \
    AND BINARY JSON_UNQUOTE(JSON_EXTRACT(registration.json, '$.spec.epoch')) = \
        COALESCE(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEpoch')), '')";

#[derive(FromMysqlRow)]
pub(crate) struct OAuthRegistrationOwner {
    pub registration_id: i64,
    pub app_id: i64,
}

pub(crate) async fn oauth_registration_owners<M: Mysql>(
    mysql: &M,
    registration_ids: Vec<i64>,
) -> MysqlResult<Vec<OAuthRegistrationOwner>> {
    if registration_ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; registration_ids.len()].join(",");
    mysql
        .fetch_all(
            format!(
                "SELECT registration.id AS registration_id, app.id AS app_id \
                 FROM kinds AS registration JOIN kinds AS app ON app.id = CASE \
                    WHEN JSON_TYPE(JSON_EXTRACT(registration.json, '$.spec.appId')) = 'INTEGER' \
                    THEN CAST(JSON_EXTRACT(registration.json, '$.spec.appId') AS SIGNED) END \
                 WHERE registration.id IN ({placeholders}) AND {ACTIVE_OAUTH_APP} AND {REGISTRATION_BINDING}"
            ),
            registration_ids,
        )
        .await
}

pub(crate) async fn find_oauth_registration<M: Mysql>(
    mysql: &M,
    registration_id: i64,
    app_id: i64,
    slug: &str,
) -> MysqlResult<Option<OAuthRegistration>> {
    mysql
        .fetch_optional(
            format!(
            "SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(registration.json, '$.spec.clientEncrypted')) AS CHAR CHARACTER SET utf8mb4) AS client_encrypted \
             FROM kinds AS registration JOIN kinds AS app ON app.id = ? \
             WHERE registration.id = ? AND app.name = ? AND {ACTIVE_OAUTH_APP} AND {REGISTRATION_BINDING}"
            ),
            (app_id, registration_id, slug),
        )
        .await
}

/// Load one user by id and username, mirroring the connector-runtime
/// dependency's
/// `db.query(User).filter(User.id == user_id, User.user_name == claims["sub"])`
/// lookup.
pub async fn find_user_by_id_and_name<M>(
    mysql: &M,
    user_id: i64,
    user_name: &str,
) -> MysqlResult<Option<UserRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            "SELECT users.id AS users_id, users.user_name AS users_user_name, \
             users.password_hash AS users_password_hash, users.email AS users_email, \
             users.git_info AS users_git_info, users.is_active AS users_is_active, \
             users.`role` AS users_role, users.auth_source AS users_auth_source, \
             users.preferences AS users_preferences, users.created_at AS users_created_at, \
             users.updated_at AS users_updated_at \
             FROM users \
             WHERE users.id = ? AND users.user_name = ? \
             LIMIT 1",
            (user_id, user_name),
        )
        .await
}

/// Load one user by id, mirroring the connector MCP server's
/// `db.get(User, user_id)` lookup for a task token.
pub async fn find_user_by_id<M>(mysql: &M, user_id: i64) -> MysqlResult<Option<UserRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            format!("SELECT {USER_COLUMNS} FROM users WHERE users.id = ? LIMIT 1"),
            (user_id,),
        )
        .await
}

const USER_COLUMNS: &str = "users.id AS users_id, users.user_name AS users_user_name, \
             users.password_hash AS users_password_hash, users.email AS users_email, \
             users.git_info AS users_git_info, users.is_active AS users_is_active, \
             users.`role` AS users_role, users.auth_source AS users_auth_source, \
             users.preferences AS users_preferences, users.created_at AS users_created_at, \
             users.updated_at AS users_updated_at";

/// Check the signed managed Task against its persisted scope in the same user lookup.
pub async fn personal_connector_user<M: Mysql>(
    mysql: &M,
    tasks_table: &'static str,
    user_id: i64,
    task_id: i64,
) -> MysqlResult<Option<UserRow>> {
    if task_id <= 0 {
        return find_user_by_id(mysql, user_id).await;
    }
    let row: Option<brz_mysql::MysqlRow> = mysql
        .fetch_optional(
            format!(
                "SELECT JSON_EXTRACT(t.json, '$.metadata.labels') AS task_labels, {USER_COLUMNS} \
         FROM users LEFT JOIN {tasks_table} t ON t.id=? AND t.user_id=? AND t.kind='Task' \
         WHERE users.id=? LIMIT 1"
            ),
            (task_id, user_id, user_id),
        )
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let labels: Option<Json<serde_json::Value>> = row.get_at(0)?;
    if labels.is_some_and(|labels| wegent_protocol::project_group_task_labels(&labels.0)) {
        return Ok(None);
    }
    UserRow::from_mysql_row(row).map(Some)
}

/// List all active `ConnectorApp` kinds rows ordered by name then id,
/// mirroring `ConnectorAppService.list_all_apps`.
pub async fn list_connector_app_kinds<M>(mysql: &M) -> MysqlResult<Vec<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_all(
            "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
             kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
             kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
             kinds.updated_at AS kinds_updated_at \
             FROM kinds \
             WHERE kinds.kind = 'ConnectorApp' AND kinds.namespace = 'system' \
             AND kinds.user_id = 0 AND kinds.is_active = 1 ORDER BY kinds.name, kinds.id",
            (),
        )
        .await
}

/// Load one active connector from the system application catalog.
pub(crate) async fn find_connector_app<M: Mysql>(
    mysql: &M,
    slug: &str,
) -> MysqlResult<Option<KindRow>> {
    load_connector_app(mysql, slug, false).await
}

pub(crate) async fn load_connector_app<M: Mysql>(
    mysql: &M,
    slug: &str,
    include_inactive: bool,
) -> MysqlResult<Option<KindRow>> {
    let active = if include_inactive {
        ""
    } else {
        " AND kinds.is_active = 1"
    };
    mysql
        .fetch_optional(
            format!(
                "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
             kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
             kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
             kinds.updated_at AS kinds_updated_at \
             FROM kinds \
             WHERE kinds.kind = 'ConnectorApp' AND kinds.namespace = 'system' \
             AND kinds.user_id = 0{active} AND kinds.name = ? LIMIT 1"
            ),
            (slug,),
        )
        .await
}

pub(crate) async fn connector_apps_at_endpoint(
    mysql: &impl Mysql,
    endpoint: &str,
) -> MysqlResult<Vec<KindRow>> {
    let authority_end = endpoint
        .split_once("://")
        .and_then(|(scheme, rest)| rest.find('/').map(|index| scheme.len() + 3 + index))
        .expect("built-in endpoint has a scheme, authority and path");
    let (authority, path) = endpoint.split_at(authority_end);
    mysql
        .fetch_all(
            "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
             kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
             kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
             kinds.updated_at AS kinds_updated_at FROM kinds \
             WHERE kinds.kind = 'ConnectorApp' AND kinds.namespace = 'system' \
             AND kinds.user_id = 0 \
             AND CAST(LOWER(LEFT(JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.mcpUrl')), ?)) AS BINARY) = ? \
             AND CAST(TRIM(TRAILING '/' FROM SUBSTRING(JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.mcpUrl')), ?)) AS BINARY) = ? \
             ORDER BY CAST(kinds.name AS BINARY)",
            (authority_end as u64, authority, authority_end as u64 + 1, path),
        )
        .await
}

/// Load one user's stored connector authorization, mirroring
/// `ConnectorConnectionService.get`'s
/// `Kind.kind/namespace/name/user_id/is_active` lookup.
pub async fn find_connector_connection<M>(
    mysql: &M,
    slug: &str,
    user_id: i64,
) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
             kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
             kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
             kinds.updated_at AS kinds_updated_at \
             FROM kinds \
             WHERE kinds.kind = 'ConnectorConnection' AND kinds.namespace = 'system' \
             AND kinds.name = ? AND kinds.user_id = ? AND kinds.is_active = 1 \
             LIMIT 1",
            (slug, user_id),
        )
        .await
}
