// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Account installation. The write name is discovered before SET NX and
//! revalidated under the same lease before the account mutation.
use super::*;
use crate::plugins_installed::{
    auto_update::kind_name,
    catalog_reconcile::reconcile_for_install,
    catalog_write::write_kind,
    sql_text::quote,
    write_coordination::{complete_plugin_write, installed_write_name},
};
use brz_mysql::{MysqlRow, MysqlTransaction, MysqlTransactionService};

#[path = "marketplace_fences.rs"]
mod fences;
#[path = "marketplace_legacy_sync.rs"]
pub(super) mod sync;

fn conflict() -> MysqlError {
    coordination_error("plugin_write_conflict")
}

pub(super) async fn legacy_install(
    state: &PluginState,
    user: &auth::InstalledPluginsUser,
    marketplace_id: i64,
    params: &InstallParams,
) -> Result<HttpResponse<Value>, FastApiError> {
    let user_id = user.id;
    let request = params.clone();
    let app = state.clone();
    let plugin=complete_plugin_write(&state.write_tracker, async move {
        let mut held=None;
        let mut abandoned=Vec::new();
        let result=app.mysql.with_transaction_options(
            MysqlTransactionOptions::default().with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |tx| {
                if request.restore_deleted {
                    abandoned=restore(tx,marketplace_id,user_id).await?;
                }
                let mut q=&mut *tx;
                let plugin=required_plugin(&mut q,marketplace_id).await?;
                reconcile_for_install(&mut q,app.redis.as_ref(),&app.entity_resolvers,user_id,marketplace_id).await?;
                let name=kind_name(&plugin.catalog_namespace,&plugin.slug);
                let existing=find(&mut q,user_id,marketplace_id,&name).await?;
                let identity=existing.map_or(name,|row|row.name);
                let lease=PluginWriteLease::acquire_names(app.redis.as_ref(),user_id,vec![identity.clone()]).await?;
                let lease=held.insert(lease);
                mutate(tx,&app,lease,user_id,marketplace_id,&request,&identity).await
            }
        ).await;
        if let Some(lease)=held {lease.release().await}
        let id=result?;
        wegent_storage::plugin_package::Storage::discard_staging(abandoned);
        let sql = format!(
            "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, \
             kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at \nFROM kinds \nWHERE kinds.id = {id}"
        );
        let row:MysqlRow=app.mysql.fetch_one(sql,()).await?;
        let document:brz_mysql::Json<Value>=row.get_required("json")?;
        kind_to_item(&super::super::KindRow{id,json:document.0}).ok_or_else(conflict)
    }).await.map_err(map_install_error)?;
    sync::finish(state, user_id, plugin, params.device_id.clone()).await
}

pub(super) async fn required_plugin(q: &mut impl MysqlExecutor, id: i64) -> MysqlResult<PluginRow> {
    plugin_row(q, id, true)
        .await?
        .ok_or_else(|| coordination_error("MARKETPLACE_PLUGIN_NOT_FOUND"))
}

async fn find(
    q: &mut impl MysqlExecutor,
    user: i64,
    id: i64,
    name: &str,
) -> MysqlResult<Option<InstalledKindRow>> {
    match find_installed(q, user, id).await? {
        Some(row) => Ok(Some(row)),
        None => find_installed_by_name(q, user, name).await,
    }
}

fn insert_sql(user: i64, name: &str, document: &Value) -> String {
    let name = quote(name);
    let json = quote(&crate::json_compat::python_json_value(document));
    format!(
        "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES ({user}, 'InstalledPlugin', {name}, 'default', {json}, 1, now(), now())"
    )
}

async fn mutate(
    tx: &mut MysqlTransactionService,
    app: &PluginState,
    lease: &PluginWriteLease<'_, brz_redis::RedisService>,
    user: i64,
    plugin_id: i64,
    params: &InstallParams,
    name: &str,
) -> MysqlResult<i64> {
    let mut revisions = lease.install_revisions(tx).await?;
    let creation = if revisions.is_empty() {
        let mut query = &mut *tx;
        let mut state = lock_plugin_sync_state(&mut query, user).await?;
        if state.id.is_none() {
            lease.verify_owned().await?;
            super::super::plugin_sync_protocol::write_sync_state(
                &mut query,
                user,
                &state,
                &state.json,
            )
            .await?;
            state = lock_plugin_sync_state(&mut query, user).await?;
        }
        Some(fences::creation_revision(&state, name)?)
    } else {
        None
    };
    lease.verify_owned().await?;
    // Session.expire_all() on admission invalidates the pre-lease catalog read.
    let plugin = required_plugin(&mut &mut *tx, plugin_id).await?;
    let canonical = kind_name(&plugin.catalog_namespace, &plugin.slug);
    let existing = find(&mut &mut *tx, user, plugin_id, &canonical).await?;
    if let Some(row) = &existing {
        if installed_write_name(tx, user, row.id).await? != name
            || !lease.owns_name(&row.name)
            || creation.is_some()
        {
            return Err(conflict());
        }
        lease.verify_owned().await?;
    } else if canonical != name || creation.is_none() {
        return Err(conflict());
    }
    let plugin = published_plugin(&mut &mut *tx, &app.entity_resolvers, user, &plugin).await?;
    check_release(params, existing.as_ref(), &plugin, user)?;
    let release = installable_release(&mut &mut *tx, &plugin, params.release_id).await?;
    let payload = install_payload(params, existing.as_ref(), &plugin, &release)?;
    lease.verify_owned().await?;
    let id = if let Some(row) = existing {
        write_kind(&mut &mut *tx, &row, &payload, Some(name), Some(true)).await?;
        row.id
    } else {
        let id = tx
            .execute(insert_sql(user, name, &payload), ())
            .await?
            .last_insert_id as i64;
        revisions = lease.install_revisions(tx).await?;
        id
    };
    if !revisions.iter().any(|revision| revision.id == id) {
        return Err(conflict());
    }
    lease.verify_owned().await?;
    for expected in &revisions {
        lease.advance_plugin_revision(tx, expected).await?;
    }
    fences::commit(tx, lease, user, name, creation).await?;
    Ok(id)
}

pub(super) const UPGRADE: &str = "Use PUT /plugins/installed/{id} to upgrade an installed plugin";
pub(super) const LATEST: &str = "New installs must use the latest marketplace release";

pub(super) fn confirmation(
    id: Option<i64>,
    version: Option<String>,
    sha: Option<String>,
) -> Result<Option<Value>, FastApiError> {
    match (id, version, sha) {
        (_, None, None) => Ok(None),
        (Some(_), Some(version), Some(sha))
            if (1..=128).contains(&version.chars().count())
                && sha.len() == 64
                && sha
                    .bytes()
                    .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f')) =>
        {
            Ok(Some(json!({"version":version,"sha256":sha})))
        }
        _ => Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Release confirmation requires ID, version and SHA-256",
        )),
    }
}

pub(super) fn verified(
    release: &PluginReleaseRow,
    confirmation: Option<&Value>,
    prior: Option<&Value>,
    connection: bool,
) -> MysqlResult<Option<Value>> {
    let previous = prior
        .and_then(|v| v.pointer("/spec/sourcePayload/confirmedRelease"))
        .filter(|v| !v.is_null());
    if previous.is_none() && confirmation.is_none() && !connection {
        return Ok(None);
    }
    let expected = json!({"version":release.version,"sha256":release.sha256});
    if let Some(input) = confirmation {
        if *input != expected {
            return Err(coordination_error("PLUGIN_RELEASE_CONFIRMATION_CHANGED"));
        }
    } else if previous != Some(&expected)
        || prior
            .and_then(|v| v.pointer("/spec/releaseId"))
            .and_then(Value::as_i64)
            != Some(release.id)
    {
        return Err(coordination_error("PLUGIN_RELEASE_CONFIRMATION_REQUIRED"));
    }
    Ok(Some(expected))
}

/// The package parser removes stale accountAuth and appends the manifest
/// declaration in PluginAccountAuthDefinition field order.
pub(super) fn order_connector_auth(components: &mut Value) {
    let Some(connectors) = components
        .get_mut("connectors")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for connector in connectors.iter_mut().filter_map(Value::as_object_mut) {
        let Some(Value::Object(mut auth)) = connector.shift_remove("accountAuth") else {
            continue;
        };
        let mut ordered = Map::new();
        ordered.insert(
            "protocolVersion".into(),
            auth.shift_remove("protocolVersion").unwrap_or(json!(1)),
        );
        for field in [
            "credentialType",
            "adapter",
            "oauth2",
            "exportMode",
            "localEnvironment",
        ] {
            if let Some(value) = auth.shift_remove(field).filter(|v| !v.is_null()) {
                ordered.insert(field.into(), value);
            }
        }
        connector.insert("accountAuth".into(), Value::Object(ordered));
    }
}

#[test]
fn account_auth_is_appended_in_declaration_order() {
    let mut components = json!({"connectors":[{"accountAuth":{"adapter":"abc","credentialType":"token","oauth2":null},"slug":"sample"}]});
    order_connector_auth(&mut components);
    assert_eq!(
        components["connectors"][0].to_string(),
        r#"{"slug":"sample","accountAuth":{"protocolVersion":1,"credentialType":"token","adapter":"abc"}}"#
    );
}

pub(super) async fn restore(
    tx: &mut MysqlTransactionService,
    plugin: i64,
    user: i64,
) -> MysqlResult<Vec<String>> {
    crate::plugins_marketplace::restore_private_install(tx, plugin, user)
        .await
        .map_err(|err| {
            coordination_error(match err.status() {
                StatusCode::NOT_FOUND => "MARKETPLACE_PLUGIN_NOT_FOUND",
                StatusCode::CONFLICT => "PRIVATE_FIRST_INSTALL_CONFLICT",
                _ => "PRIVATE_INSTALL_FAILED",
            })
        })
}

pub(super) fn check_release(
    params: &InstallParams,
    existing: Option<&InstalledKindRow>,
    plugin: &PluginRow,
    user: i64,
) -> MysqlResult<()> {
    if let Some(id) = params.release_id {
        if existing.is_some_and(|row| {
            row.is_active || plugin.visibility != "personal" || plugin.owner_user_id != user
        }) {
            return Err(coordination_error(UPGRADE));
        }
        if id != plugin.latest_release_id {
            return Err(coordination_error(LATEST));
        }
    }
    Ok(())
}

pub(super) fn install_payload(
    params: &InstallParams,
    existing: Option<&InstalledKindRow>,
    plugin: &PluginRow,
    release: &PluginReleaseRow,
) -> MysqlResult<Value> {
    let prior = existing.map(|row| row.json.0.to_value());
    let connection = release.scan_report_json.0.to_value()["connectionBundle"] == true;
    let confirmed = verified(
        release,
        params.confirmation.as_ref(),
        prior.as_ref(),
        connection,
    )?;
    let mut payload = match prior.as_ref() {
        Some(old)
            if existing.is_some_and(|r| r.is_active)
                || old.pointer("/spec/sourcePayload/builtinCloud") == Some(&Value::Bool(true)) =>
        {
            installed_release_payload(old, plugin, release)
        }
        _ => installed_payload(plugin, release),
    };
    if connection {
        payload["spec"]["sourcePayload"]["connectionBundle"] = json!(true)
    }
    if let Some(confirmed) = confirmed {
        payload["spec"]["updatePolicy"] = json!("manual");
        payload["spec"]["sourcePayload"]["confirmedRelease"] = confirmed;
    }
    Ok(payload)
}
