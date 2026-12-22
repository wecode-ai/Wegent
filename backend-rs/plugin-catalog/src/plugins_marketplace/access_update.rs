// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Personal plugin access mutations. Never remove grants while an active
//! recipient still needs coordinated device uninstallation.
use super::super::db::{
    InstalledKindRow, KIND_COLUMNS, PLUGIN_COLUMNS, PluginRow, USER_COLUMNS, UserRow,
};
use super::{PluginAccess, get_marketplace_plugin_access};
use crate::{
    CatalogState,
    auth::SessionUser,
    http_compat::FastApiError,
    transaction_outcome::{self, Completion},
};
use brz_http_server::{HttpResponse, StatusCode};
use brz_mysql::MysqlTransaction;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Scope {
    Private,
    Restricted,
}
#[derive(Deserialize)]
struct Update {
    #[serde(default, rename = "allowCopy")]
    allow_copy: bool,
    scope: Scope,
    #[serde(default)]
    targets: Vec<Target>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    entity_id: String,
    entity_type: String,
    #[serde(default, rename = "displayName")]
    _display_name: String,
}
fn validate(body: &[u8]) -> Result<Update, FastApiError> {
    let invalid = || {
        FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid plugin access request",
        )
    };
    let req: Update = serde_json::from_slice(body).map_err(|_| invalid())?;
    if matches!(req.scope, Scope::Restricted) {
        if req.targets.is_empty() {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Restricted sharing requires at least one member or department",
            ));
        }
        if req.targets.iter().any(|t| {
            t.entity_id.is_empty()
                || t.entity_id.chars().count() > 100
                || !matches!(
                    t.entity_type.as_str(),
                    "user" | "org_department" | "namespace"
                )
        }) {
            return Err(invalid());
        }
    }
    Ok(req)
}

async fn approved_users<T: MysqlTransaction>(
    tx: &mut T,
    owner: i64,
    req: &Update,
) -> Result<Vec<UserRow>, FastApiError> {
    if matches!(req.scope, Scope::Private) {
        return Ok(Vec::new());
    }
    let mut users = Vec::new();
    for target in &req.targets {
        if target.entity_type != "user" {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Invalid plugin share department",
            ));
        }
        let invalid = || {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Invalid plugin share user",
            )
        };
        let id = target.entity_id.parse::<i64>().map_err(|_| invalid())?;
        if id == owner || users.iter().any(|u: &UserRow| u.id == id) {
            continue;
        }
        let row: Option<UserRow> = tx
            .fetch_optional(
                format!("SELECT {USER_COLUMNS} FROM users WHERE users.id = ?"),
                (id,),
            )
            .await
            .map_err(db_error)?;
        users.push(row.filter(|u| u.is_active).ok_or_else(invalid)?);
    }
    if users.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Restricted sharing requires at least one member or department",
        ));
    }
    Ok(users)
}

async fn update<T: MysqlTransaction>(
    tx: &mut T,
    owner: i64,
    plugin_id: i64,
    req: &Update,
) -> Result<Completion<()>, FastApiError> {
    let plugin: Option<PluginRow> = tx
        .fetch_optional(
            format!("SELECT {PLUGIN_COLUMNS} FROM plugins WHERE plugins.id = ? LIMIT 1 FOR UPDATE"),
            (plugin_id,),
        )
        .await
        .map_err(db_error)?;
    let plugin = plugin
        .filter(|p| p.owner_user_id == owner)
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Owned plugin not found"))?;
    if plugin.status != "published" || plugin.visibility != "personal" {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Plugin is not shareable",
        ));
    }
    let users = approved_users(tx, owner, req).await?;
    let kinds: Vec<InstalledKindRow> = tx
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'InstalledPlugin' AND \
             kinds.namespace = 'default' AND kinds.user_id != ? AND kinds.is_active IS \
             true"
            ),
            (owner,),
        )
        .await
        .map_err(db_error)?;
    if kinds.iter().any(|k| {
        k.json.0.to_value()["spec"]["pluginId"].as_i64() == Some(plugin_id)
            && !users.iter().any(|u| u.id == k.user_id)
    }) {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Active installations require coordinated revocation",
        ));
    }
    tx.execute(
        "DELETE FROM resource_members WHERE resource_members.resource_type IN \
             ('Plugin', 'PLUGIN') AND resource_members.resource_id = ?",
        (plugin_id,),
    )
    .await
    .map_err(db_error)?;
    let allow_copy = req.allow_copy && !users.is_empty();
    if plugin.allow_copy != allow_copy {
        tx.execute(
            "UPDATE plugins SET allow_copy=?, updated_at=? WHERE plugins.id = ?",
            (allow_copy, chrono::Local::now().naive_local(), plugin_id),
        )
        .await
        .map_err(db_error)?;
    }
    for u in users {
        tx.execute(
            "INSERT INTO resource_members (resource_type, resource_id, entity_type, \
             entity_id, entity_display_name, user_id, `role`, status, invited_by_user_id, \
             share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, \
             requested_at, created_at, updated_at) VALUES ('Plugin', ?, 'user', ?, ?, ?, \
             'Reporter', 'approved', ?, 0, ?, ?, 0, ?, now(), now())",
            (
                plugin_id,
                u.id.to_string(),
                u.user_name,
                u.id,
                owner,
                owner,
                chrono::Local::now().naive_local(),
                chrono::Utc::now().naive_utc(),
            ),
        )
        .await
        .map_err(db_error)?;
    }
    Ok(Completion::Commit(()))
}
fn db_error(_: brz_mysql::MysqlError) -> FastApiError {
    FastApiError::internal()
}
#[brz_http_server::put("/api/plugins/marketplace/:plugin_id/access")]
async fn update_marketplace_plugin_access(
    #[inject(state)] state: &CatalogState,
    #[auth] user: SessionUser,
    plugin_id: i64,
    #[header("x-request-id")] request_id: Option<&str>,
    body: &[u8],
) -> Result<HttpResponse<PluginAccess>, FastApiError> {
    let req = validate(body)?;
    transaction_outcome::run(
        &state.mysql,
        async |tx| update(tx, user.id.into(), plugin_id, &req).await,
        FastApiError::internal,
    )
    .await?;
    get_marketplace_plugin_access(state, user, plugin_id, request_id).await
}
#[test]
fn access_update_requires_explicit_scope() {
    assert!(validate(br#"{"scope":"private","targets":[],"allowCopy":false}"#).is_ok());
    assert!(validate(br#"{"scope":"restricted","targets":[]}"#).is_err());
    assert!(validate(br#"{}"#).is_err());
    assert!(
        crate::registered_routes()
            .iter()
            .any(|(p, m)| *p == "/api/plugins/marketplace/:plugin_id/access" && *m & 64 != 0)
    );
}
