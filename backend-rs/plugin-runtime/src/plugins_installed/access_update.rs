// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Change grants and retire revoked installations in the same transaction.
use crate::plugins_installed::write_coordination::{
    PluginWriteLease, complete_plugin_write, coordination_error, http_error,
};
use crate::{
    PluginState,
    auth::SessionUser,
    http_compat::FastApiError,
    plugins_marketplace::{PluginAccess, plugin_access},
    sql_support::{
        StatementArg::{Int, Str},
        id_in_clause,
    },
};
use brz_http_server::{HttpResponse, StatusCode};
use brz_mysql::{
    MysqlIsolationLevel, MysqlTransaction, MysqlTransactionOptions, MysqlTransactionService,
};
use futures_util::{StreamExt, stream};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
#[path = "access_revocation.rs"]
mod revocation;
type Lease<'a> = PluginWriteLease<'a, brz_redis::RedisService>;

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

async fn approved_users(
    tx: &mut MysqlTransactionService,
    owner: i64,
    req: &Update,
) -> Result<BTreeMap<i64, String>, FastApiError> {
    if matches!(req.scope, Scope::Private) {
        return Ok(BTreeMap::new());
    }
    let invalid = |msg| FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, msg);
    let mut ids = BTreeSet::new();
    for target in &req.targets {
        if target.entity_type != "user" {
            return Err(invalid("Invalid plugin share department"));
        }
        let id = target
            .entity_id
            .parse::<i64>()
            .map_err(|_| invalid("Invalid plugin share user"))?;
        if id != owner {
            ids.insert(id);
        }
    }
    if ids.is_empty() {
        return Err(invalid(
            "Restricted sharing requires at least one member or department",
        ));
    }
    let (filter, args) = id_in_clause("id", &ids.into_iter().collect::<Vec<_>>());
    let count = args.len();
    let users: Vec<(i64, String)> = tx
        .fetch_all(
            format!("SELECT id,user_name FROM users WHERE is_active=true AND {filter}"),
            args,
        )
        .await
        .map_err(db_error)?;
    if users.len() != count {
        return Err(invalid("Invalid plugin share user"));
    }
    Ok(users.into_iter().collect())
}

async fn replace_grants(
    tx: &mut MysqlTransactionService,
    owner: i64,
    plugin: i64,
    users: BTreeMap<i64, String>,
) -> Result<(), FastApiError> {
    tx.execute(
        "DELETE FROM resource_members WHERE resource_type IN ('Plugin','PLUGIN') AND resource_id=?",
        (plugin,),
    )
    .await
    .map_err(db_error)?;
    if users.is_empty() {
        return Ok(());
    }
    let values = vec![
        "('Plugin',?,'user',?,?,?,'Reporter','approved',?,0,?,NOW(),0,UTC_TIMESTAMP(),NOW(),NOW())";
        users.len()
    ]
    .join(",");
    let args = users
        .into_iter()
        .flat_map(|(id, name)| {
            [
                Int(plugin),
                Str(id.to_string()),
                Str(name),
                Int(id),
                Int(owner),
                Int(owner),
            ]
        })
        .collect::<Vec<_>>();
    tx.execute(format!("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,entity_display_name,user_id,`role`,status,invited_by_user_id,share_link_id,reviewed_by_user_id,reviewed_at,copied_resource_id,requested_at,created_at,updated_at) VALUES {values}"),args).await.map_err(db_error)?;
    Ok(())
}

async fn update<'a>(
    tx: &mut MysqlTransactionService,
    state: &'a PluginState,
    held: &mut Vec<Lease<'a>>,
    owner: i64,
    plugin: i64,
    req: &Update,
) -> Result<Completion<Vec<(i64, i64)>>, FastApiError> {
    let row:Option<(String,String,bool,String,String)>=tx.fetch_optional(
        "SELECT status,visibility,allow_copy,catalog_namespace,slug FROM plugins WHERE id=? AND owner_user_id=? FOR UPDATE",
        (plugin,owner)).await.map_err(db_error)?;
    let (status, visibility, copy, namespace, slug) =
        row.ok_or_else(|| FastApiError::not_found("Owned plugin not found"))?;
    if status != "published" || visibility != "personal" {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Plugin is not shareable",
        ));
    }
    let users = approved_users(tx, owner, req).await?;
    let name = crate::plugins_installed::auto_update::kind_name(&namespace, &slug);
    let revoked = revocation::stage(tx, state, held, owner, plugin, &name, &users)
        .await
        .map_err(http_error)?;
    let allow = req.allow_copy && !users.is_empty();
    if copy != allow {
        tx.execute(
            "UPDATE plugins SET allow_copy=?, updated_at=? WHERE id=?",
            (allow, chrono::Local::now().naive_local(), plugin),
        )
        .await
        .map_err(db_error)?;
    }
    replace_grants(tx, owner, plugin, users).await?;
    revocation::verify(held).await.map_err(http_error)?;
    Ok(Completion::Commit(revoked))
}
fn db_error(_: brz_mysql::MysqlError) -> FastApiError {
    FastApiError::internal()
}
#[brz_http_server::put("/api/plugins/marketplace/:plugin_id/access")]
async fn update_marketplace_plugin_access(
    #[inject(state)] state: &PluginState,
    #[auth] user: SessionUser,
    plugin_id: i64,
    #[header("x-request-id")] request_id: Option<&str>,
    body: &[u8],
) -> Result<HttpResponse<PluginAccess>, FastApiError> {
    let req = validate(body)?;

    let app = state.clone();
    let owner = i64::from(user.id);
    let count = complete_plugin_write(&state.write_tracker, async move {
        let mut held = Vec::new();
        let result = transaction_outcome::run_with_options(
            &app.mysql,
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |tx| update(tx, &app, &mut held, owner, plugin_id, &req).await,
            FastApiError::internal,
        )
        .await;
        stream::iter(held)
            .for_each_concurrent(8, |lease| lease.release())
            .await;
        Ok(result.map(|revoked| {
            let count = revoked.len();
            if count > 0 {
                schedule(app, revoked);
            }
            count
        }))
    })
    .await
    .map_err(http_error)??;
    plugin_access(&state.mysql, owner, plugin_id, count, request_id).await
}

fn schedule(app: PluginState, mut revoked: Vec<(i64, i64)>) {
    // drain processes all pending removals for a single account.
    revoked.dedup_by_key(|row| row.0);
    tokio::spawn(async move {
        let app = &app;
        stream::iter(revoked)
            .for_each_concurrent(4, |(user, id)| async move {
                if super::removal::drain(app, user, id, None, false)
                    .await
                    .is_err()
                {
                    tracing::warn!(user, id, "revoked plugin cleanup deferred to heartbeat");
                }
            })
            .await;
    });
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
