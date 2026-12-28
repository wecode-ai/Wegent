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
use std::collections::HashSet;

use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult, MysqlTransaction};
use chrono::NaiveDateTime;
use wegent_backend_persistence::task_routing::ByTaskId;
use wegent_identity::sql_support::quote_sql_literal;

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

macro_rules! kind_columns {
    ($document:literal) => {
        concat!(
            "kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
             kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, ",
            $document,
            " AS kinds_json, kinds.is_active AS kinds_is_active, \
             kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at"
        )
    };
}

pub(crate) const KIND_COLUMNS: &str = kind_columns!("kinds.json");

/// Kinds have no unique natural key. Serialize catalog creation before looking
/// up a slug, even at READ COMMITTED. Existing applications lock their own row.
pub(crate) async fn lock_catalog_creation(tx: &mut impl MysqlTransaction) -> MysqlResult<()> {
    let _: brz_mysql::MysqlRow = tx
        .fetch_one("SELECT id FROM users ORDER BY id LIMIT 1 FOR UPDATE", ())
        .await?;
    Ok(())
}

// Keep the binding, epoch and visibility intact. Only full discovery and
// invocation need the potentially large inline HTTP action schemas.
pub(crate) const SUMMARY_COLUMNS: &str =
    kind_columns!("JSON_REMOVE(kinds.json, '$.spec.httpTools')");

// Session setup needs the disconnect marker and preferred registration even
// on inactive rows. Only external tickets need to establish grant usability.
pub(crate) const GRANT_BINDING_COLUMNS: &str = kind_columns!(
    "JSON_OBJECT('spec', JSON_OBJECT(\
     'oauthDisconnectId', JSON_EXTRACT(kinds.json, '$.spec.oauthDisconnectId'), \
     'oauthRegistrationId', JSON_EXTRACT(kinds.json, '$.spec.oauthRegistrationId')))"
);
pub(crate) const GRANT_STATUS_COLUMNS: &str =
    kind_columns!("JSON_REMOVE(kinds.json, '$.spec.toolSummaries')");

// Match row_to_app's exact lazy modes. Compact discovery still needs eager schemas.
pub(crate) const COMPACT_COLUMNS: &str = kind_columns!(
    "IF(CAST(JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.toolLoadingMode')) AS BINARY) \
     IN ('lazy','skill'), JSON_REMOVE(kinds.json, '$.spec.httpTools'), kinds.json)"
);

/// Load one user by username, mirroring `get_current_user`'s `first()` lookup.
pub async fn find_user_by_name<M>(mysql: &M, user_name: &str) -> MysqlResult<Option<UserRow>>
where
    M: Mysql,
{
    let (statement, args) = user_by_name_query(user_name);
    mysql.fetch_optional(statement, args).await
}

pub(crate) fn user_by_name_query(user_name: &str) -> (String, Vec<&str>) {
    // Match Source's text query for ordinary names. Keep binding for names
    // that need escaping so the connection's SQL mode cannot change it.
    if user_name
        .bytes()
        .any(|byte| matches!(byte, b'\'' | b'\\') || byte.is_ascii_control())
    {
        return (
            format!("SELECT {USER_COLUMNS} FROM users WHERE users.user_name = ? LIMIT 1"),
            vec![user_name],
        );
    }
    (
        format!(
            "SELECT {USER_COLUMNS} FROM users WHERE users.user_name = {} LIMIT 1",
            quote_sql_literal(user_name)
        ),
        Vec::new(),
    )
}

pub(super) mod current_grant;

/// Read a dynamic grant only while its binding belongs to the current app epoch.
pub(crate) async fn find_bound_app_connection<M: Mysql>(
    mysql: &M,
    slug: &str,
    user_id: i64,
    app: Option<(i64, &str)>,
) -> MysqlResult<Option<KindRow>> {
    if let Some((app_id, resource)) = app {
        return current_grant::load(mysql, slug, user_id, app_id, resource).await;
    }
    // A token lookup by slug alone has no app snapshot to validate against.
    // Keep the database-side registration and epoch checks for that path.
    mysql
        .fetch_optional(
            format!("SELECT {KIND_COLUMNS} \
             FROM kinds WHERE kinds.kind = 'ConnectorConnection' AND kinds.namespace = 'system' \
             AND kinds.name = ? AND kinds.user_id = ? AND kinds.is_active = 1 \
             AND EXISTS (SELECT 1 FROM kinds AS registration JOIN kinds AS app ON app.id = CASE \
                   WHEN JSON_TYPE(JSON_EXTRACT(registration.json, '$.spec.appId')) = 'INTEGER' \
                   THEN CAST(JSON_EXTRACT(registration.json, '$.spec.appId') AS SIGNED) END \
                 WHERE registration.id = CASE \
                   WHEN JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.oauthRegistrationId')) = 'INTEGER' \
                   THEN CAST(JSON_EXTRACT(kinds.json, '$.spec.oauthRegistrationId') AS SIGNED) END \
                 AND app.name = kinds.name \
                 AND JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.mcpUrl')) IS NOT NULL \
                 AND {REGISTRATION_OWNER}) LIMIT 1"),
            (slug, user_id),
        )
        .await
}

#[derive(FromMysqlRow)]
pub(crate) struct OAuthRegistration {
    pub client_encrypted: String,
}

const REGISTRATION_OWNER: &str = "registration.kind = 'ConnectorOAuthRegistration' \
    AND registration.namespace = 'system' AND registration.user_id = 0 AND registration.is_active = 1 \
    AND app.kind IN ('ConnectorApp','PersonalConnectorApp') AND app.namespace = 'system' AND app.user_id = 0 AND app.is_active = 1 \
    AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.enabled')), 'true') = 'true' \
    AND JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.authType')) = 'oauth2' \
    AND JSON_TYPE(JSON_EXTRACT(registration.json, '$.spec.appId')) = 'INTEGER' \
    AND JSON_EXTRACT(registration.json, '$.spec.appId') = CAST(app.id AS JSON) \
    AND JSON_TYPE(JSON_EXTRACT(registration.json, '$.spec.epoch')) = 'STRING' \
    AND BINARY JSON_UNQUOTE(JSON_EXTRACT(registration.json, '$.spec.epoch')) = \
        COALESCE(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEpoch')), '')";

/// Read only non-secret binding metadata. Compare against the caller's
/// catalog snapshot, leaving live authorization and refresh checks separate.
pub(crate) async fn binding_owners<M: Mysql>(
    mysql: &M,
    ids: impl IntoIterator<Item = i64>,
) -> MysqlResult<std::collections::HashMap<i64, (i64, String)>> {
    let ids = ids.into_iter().collect::<brz_collections::BrzHashSet<_>>();
    if ids.is_empty() {
        return Ok(Default::default());
    }
    let ids = ids
        .into_iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let field = |key: &str| {
        format!(r#"JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"{key}\"')"#)
    };
    let rows: Vec<brz_mysql::MysqlRow> = mysql
        .fetch_all(
            format!(
                "SELECT kinds.id AS kinds_id, {} AS anon_1, {} AS anon_2 FROM kinds \
         WHERE kinds.kind = 'ConnectorOAuthRegistration' AND kinds.namespace = 'system' \
         AND kinds.user_id = 0 AND kinds.is_active = 1 AND kinds.id IN ({ids})",
                field("appId"),
                field("epoch")
            ),
            (),
        )
        .await?;
    let mut owners = std::collections::HashMap::new();
    for row in rows {
        if let (Some(Json(id)), Some(Json(epoch))) = (
            row.get::<Json<serde_json::Value>>("anon_1")?,
            row.get::<Json<serde_json::Value>>("anon_2")?,
        ) && let (Some(app_id), serde_json::Value::String(epoch)) = (id.as_i64(), epoch)
        {
            owners.insert(row.get_required("kinds_id")?, (app_id, epoch));
        }
    }
    Ok(owners)
}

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
                 WHERE registration.id IN ({placeholders}) AND {REGISTRATION_OWNER}"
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
             WHERE registration.id = ? AND app.name = ? AND {REGISTRATION_OWNER}"
            ),
            (app_id, registration_id, slug),
        )
        .await
}

/// Load one user by id and username, mirroring the connector-runtime
/// dependency's
/// `db.query(User).filter(User.id == user_id, User.user_name == claims["sub"])`
/// lookup.
///
/// The source session renders both values inline, so the statement arrives as
/// COM_QUERY with literals (`users.id = 5000`). Keep that protocol shape by
/// inlining the values instead of passing bound arguments, which would force a
/// prepared statement.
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
            &format!(
                "SELECT users.id AS users_id, users.user_name AS users_user_name, \
                 users.password_hash AS users_password_hash, users.email AS users_email, \
                 users.git_info AS users_git_info, users.is_active AS users_is_active, \
                 users.`role` AS users_role, users.auth_source AS users_auth_source, \
                 users.preferences AS users_preferences, users.created_at AS users_created_at, \
                 users.updated_at AS users_updated_at \
                 FROM users \
                 WHERE users.id = {user_id} AND users.user_name = {} \
                 LIMIT 1",
                quote_sql_literal(user_name)
            ),
            (),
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
            format!("SELECT {USER_COLUMNS} FROM users WHERE users.id = ?"),
            (user_id,),
        )
        .await
}

pub(crate) const USER_COLUMNS: &str = "users.id AS users_id, users.user_name AS users_user_name, \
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
        .route(ByTaskId(task_id as u64))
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

/// Match the exact slug even with a case-insensitive database collation.
/// Shared profiles request only the referenced definitions. Grants are batched by user_responses.
pub(crate) async fn referenced_apps(mysql: &impl Mysql, scope: &str) -> MysqlResult<Vec<KindRow>> {
    let refs = scope.split(',').collect::<HashSet<_>>();
    let names = refs
        .iter()
        .map(|s| quote_sql_literal(s))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT {SUMMARY_COLUMNS} FROM kinds WHERE kinds.namespace = 'system' AND kinds.user_id = 0 \
         AND kinds.kind IN ('ConnectorApp','PersonalConnectorApp') AND kinds.is_active = 1 AND kinds.name IN ({names})"
    );
    let rows: Vec<KindRow> = mysql.fetch_all(sql, ()).await?;
    Ok(rows
        .into_iter()
        .filter(|row| {
            refs.contains(row.kinds_name.as_str())
                && (row.kinds_kind == "PersonalConnectorApp")
                    == crate::oauth::personal::custom(&row.kinds_name)
        })
        .collect())
}

pub(crate) async fn scoped_catalog<M: Mysql>(
    mysql: &M,
    slug: Option<&str>,
    user_id: i64,
    columns: &'static str,
) -> MysqlResult<Vec<KindRow>> {
    match slug {
        None => projected_catalog(mysql, user_id, columns).await,
        Some(slug) => Ok(projected_app_by_slug(mysql, slug, columns)
            .await?
            .filter(|row| row.kinds_name == slug)
            .into_iter()
            .collect()),
    }
}

#[cfg(test)]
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
    if crate::oauth::personal::custom(slug) {
        return personal_app(mysql, slug).await;
    }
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

/// Load one active `ConnectorApp` kinds row by its catalog slug, mirroring
/// `ConnectorAppService._find_row_by_slug` (`kind/namespace/name/user_id`).
///
/// The source session renders the slug inline, so the statement arrives as
/// COM_QUERY with `kinds.name = '<slug>'`. Keep that protocol shape by inlining
/// the value instead of passing a bound argument.
pub async fn find_connector_app_by_slug<M>(mysql: &M, slug: &str) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    projected_app_by_slug(mysql, slug, KIND_COLUMNS).await
}

pub(crate) async fn projected_app_by_slug(
    mysql: &impl Mysql,
    slug: &str,
    columns: &'static str,
) -> MysqlResult<Option<KindRow>> {
    if crate::oauth::personal::custom(slug) {
        return personal_app(mysql, slug).await;
    }
    mysql
        .fetch_optional(
            &format!(
                "SELECT {columns} FROM kinds \
                 WHERE kinds.kind = 'ConnectorApp' AND kinds.namespace = 'system' \
                 AND kinds.name = {} AND kinds.user_id = 0 AND kinds.is_active = 1 \
                 LIMIT 1",
                quote_sql_literal(slug)
            ),
            (),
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

/// Read the requested grants in one query. Personal credential forms also
/// need the last revocation marker, even while the row is inactive.
pub(crate) async fn list_connector_connections<'a, M, I>(
    mysql: &M,
    user_id: i64,
    slugs: I,
) -> MysqlResult<Vec<KindRow>>
where
    M: Mysql,
    I: IntoIterator<Item = (&'a str, bool)> + Send,
{
    let mut names = Vec::new();
    let mut history = Vec::new();
    for (slug, include_inactive) in slugs {
        let name = quote_sql_literal(slug);
        if include_inactive {
            history.push(name.clone());
        }
        names.push(name);
    }
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let activity = if history.is_empty() {
        "kinds.is_active = 1".to_owned()
    } else {
        format!(
            "(kinds.is_active = 1 OR kinds.name IN ({}))",
            history.join(", ")
        )
    };
    mysql
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds \
                 WHERE kinds.kind = 'ConnectorConnection' AND kinds.namespace = 'system' \
                 AND kinds.user_id = {user_id} AND kinds.name IN ({}) AND {activity}",
                names.join(", ")
            ),
            (),
        )
        .await
}

/// Load one user's stored connector authorization, mirroring
/// `ConnectorConnectionService.get`'s
/// `Kind.kind/namespace/name/user_id/is_active` lookup.
///
/// The source session binds no parameters: SQLAlchemy renders the slug and
/// user id inline, so the statement arrives as COM_QUERY. Keep it that way by
/// inlining the request values instead of passing bound arguments.
pub async fn find_connector_connection<M>(
    mysql: &M,
    slug: &str,
    user_id: i64,
) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(connector_connection_statement(slug, user_id), ())
        .await
}

pub(super) fn connector_connection_statement(slug: &str, user_id: i64) -> String {
    format!(
        "SELECT {KIND_COLUMNS} \
                 FROM kinds \
                 WHERE kinds.kind = 'ConnectorConnection' AND kinds.namespace = 'system' \
                 AND kinds.name = {} AND kinds.user_id = {} AND kinds.is_active = 1 \
                 LIMIT 1",
        quote_sql_literal(slug),
        user_id
    )
}

/// Even a revoked connection supersedes the legacy personal MCP configuration.
pub async fn has_connector_history<M: Mysql>(
    mysql: &M,
    user_id: i64,
    slug: &str,
) -> MysqlResult<bool> {
    Ok(connector_history(mysql, user_id, slug).await?.is_some())
}

pub(crate) async fn connector_history<M: Mysql>(
    mysql: &M,
    user_id: i64,
    slug: &str,
) -> MysqlResult<Option<KindRow>> {
    mysql.fetch_optional(format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'ConnectorConnection' AND kinds.namespace = 'system' AND kinds.name = {} AND kinds.user_id = {user_id} LIMIT 1",
        quote_sql_literal(slug)),()).await
}

async fn personal_app(mysql: &impl Mysql, slug: &str) -> MysqlResult<Option<KindRow>> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.name = ? \
                 AND kinds.kind = 'PersonalConnectorApp' AND kinds.user_id = 0 \
                 AND kinds.namespace = 'system' AND kinds.is_active = 1 LIMIT 1"
            ),
            (slug,),
        )
        .await
}

#[cfg(test)]
pub(crate) async fn user_catalog(mysql: &impl Mysql, user_id: i64) -> MysqlResult<Vec<KindRow>> {
    projected_catalog(mysql, user_id, KIND_COLUMNS).await
}

/// Only the caller's own registrations and accepted shares enter their full catalog.
/// Deduplicate identifiers before reading the application documents.
pub(crate) async fn projected_catalog(
    mysql: &impl Mysql,
    user_id: i64,
    columns: &'static str,
) -> MysqlResult<Vec<KindRow>> {
    let sql = format!(
        "SELECT {columns} FROM kinds \
         WHERE kinds.kind = 'ConnectorApp' AND kinds.namespace = 'system' \
           AND kinds.user_id = 0 AND kinds.is_active = 1 \
         UNION ALL SELECT {KIND_COLUMNS} FROM (\
           SELECT /*+ INDEX(link ix_kinds_user_kind_ns_active) */ \
             CAST(JSON_UNQUOTE(JSON_EXTRACT(link.json,'$.spec.appId')) AS UNSIGNED) AS app_id \
           FROM kinds AS link WHERE link.user_id = ? AND link.kind = 'PersonalConnectorLink' \
             AND link.namespace = 'system' AND link.is_active = 1 \
           UNION SELECT /*+ INDEX(c ix_kinds_user_kind_ns_active) INDEX(a idx_kinds_name_kind_ns_active) */ a.id \
           FROM kinds AS c STRAIGHT_JOIN kinds AS a ON a.name = c.name AND a.kind = 'PersonalConnectorApp' \
             AND a.user_id = 0 AND a.namespace = 'system' AND a.is_active = 1 \
           WHERE c.user_id = ? AND c.kind = 'ConnectorConnection' AND c.namespace = 'system' \
             AND c.name LIKE 'umcp-%' AND c.is_active = 1 \
         ) AS refs STRAIGHT_JOIN kinds ON kinds.id = refs.app_id \
         WHERE kinds.user_id = 0 AND kinds.kind = 'PersonalConnectorApp' \
           AND kinds.namespace = 'system' AND kinds.is_active = 1 ORDER BY kinds_name,kinds_id"
    );
    mysql.fetch_all(sql, (user_id, user_id)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    /// The connector-runtime auth and catalog lookups render their request
    /// values inline, so every statement keeps the source's COM_QUERY text
    /// protocol instead of a prepared statement with bound arguments. The
    /// recorded exchange shows `users.id = 5000` / `kinds.name = 'wegent-sites'`
    /// as literals with no parameters.
    #[tokio::test]
    async fn connector_lookups_keep_the_text_protocol() {
        let mysql = KindQueryCapture::default();
        find_user_by_id_and_name(&mysql, 5000, "linhan6")
            .await
            .unwrap();
        find_connector_app_by_slug(&mysql, "wegent-sites")
            .await
            .unwrap();
        find_user_by_name(&mysql, "fixture-user").await.unwrap();
        find_user_by_name(&mysql, "o'neil").await.unwrap();

        let queries = mysql.queries();
        assert_eq!(queries.len(), 4);

        assert_eq!(queries[0].args, 0);
        assert!(queries[0].sql.contains("users.id = 5000"));
        assert!(queries[0].sql.contains("users.user_name = 'linhan6'"));

        assert_eq!(queries[1].args, 0);
        assert!(queries[1].sql.contains("kinds.name = 'wegent-sites'"));
        assert!(queries[1].sql.contains("kinds.user_id = 0"));

        assert_eq!(queries[2].args, 0);
        assert!(queries[2].sql.contains("users.user_name = 'fixture-user'"));

        assert_eq!(queries[3].args, 1);
        assert!(queries[3].sql.contains("users.user_name = ?"));
    }
}
