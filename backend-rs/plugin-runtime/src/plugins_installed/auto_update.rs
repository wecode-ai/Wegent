// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/plugins/installed/auto-update-batch` implementation.
//!
//! Candidate discovery runs outside write leases. A busy installation is
//! skipped so another eligible plugin can advance. The selected installation
//! is revalidated and updated in one pinned transaction under its Redis lease,
//! preserving runtime preferences and checking both intent and write revisions.

use std::collections::{HashMap, HashSet};

use brz_mysql::{Mysql, MysqlResult, MysqlTransaction};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::PluginState;
use crate::json_compat::{python_str, python_strip, python_truthy};
use crate::permissions::{EntityResolvers, ResolutionPurpose};
use crate::plugins_marketplace::db::{
    InstalledKindRow, KIND_COLUMNS, NamespaceRow, PLUGIN_COLUMNS, PluginReleaseRow, PluginRow,
    ResourceMemberRow, UserRepository,
};
use brz_mysql::MysqlExecutor;

use super::auth;
use super::write_coordination::{
    PluginWriteLease, business_revision, complete_plugin_write, coordination_error, http_error,
};
use crate::http_compat::FastApiError;

/// Keep each poll bounded while draining updates across successive calls.
const AUTO_UPDATE_BATCH_SIZE: usize = 1;

/// Success-response model (`PluginAutoUpdateBatchResponse`) field order.
#[derive(Debug, Serialize)]
struct PluginAutoUpdateItem {
    #[serde(rename = "installedPluginId")]
    installed_plugin_id: i64,
    #[serde(rename = "pluginId")]
    plugin_id: i64,
    #[serde(rename = "fromReleaseId")]
    from_release_id: i64,
    #[serde(rename = "toReleaseId")]
    to_release_id: i64,
    version: String,
}

/// One bounded batch of automatic marketplace plugin updates.
#[derive(Debug, Serialize)]
struct PluginAutoUpdateBatchResponse {
    updated: Vec<PluginAutoUpdateItem>,
    #[serde(rename = "updatedCount")]
    updated_count: usize,
    #[serde(rename = "remainingCount")]
    remaining_count: usize,
}

impl PluginAutoUpdateBatchResponse {
    fn empty() -> Self {
        Self {
            updated: Vec::new(),
            updated_count: 0,
            remaining_count: 0,
        }
    }
}

/// POST /api/plugins/installed/auto-update-batch: the plugins-installed free
/// function, injecting the process-lifetime application state.
#[brz_http_server::post("/api/plugins/installed/auto-update-batch")]
async fn auto_update_installed_plugins(
    #[inject(state)] state: &PluginState,
    #[auth] user: auth::InstalledPluginsUser,
    delivery_mode: Option<String>,
) -> Result<PluginAutoUpdateBatchResponse, FastApiError> {
    match delivery_mode.as_deref() {
        None => {}
        Some("local_pull_v1") if super::local_sync::enabled() => {}
        Some("local_pull_v1") => {
            return Err(FastApiError::detail(
                brz_http_server::StatusCode::CONFLICT,
                "LOCAL_SYNC_DISABLED",
            ));
        }
        Some(_) => {
            return Err(FastApiError::detail(
                brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
                "LOCAL_SYNC_PROTOCOL_UNSUPPORTED",
            ));
        }
    };
    let mysql = state.mysql.clone();
    let redis = state.redis.clone();
    let resolvers = state.entity_resolvers.clone();
    complete_plugin_write(&state.write_tracker, async move {
        auto_update_batch(&mysql, redis.as_ref(), &resolvers, user.id).await
    })
    .await
    .map_err(http_error)
}

/// Discover candidates without preventing authentication or installation.
async fn list_installed_kinds<T>(
    transaction: &mut T,
    user_id: i64,
) -> MysqlResult<Vec<InstalledKindRow>>
where
    T: MysqlTransaction,
{
    transaction
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? AND kinds.kind = \
                 'InstalledPlugin' AND kinds.namespace = 'default' AND kinds.is_active IS true \
                 ORDER BY kinds.id ASC"
            ),
            (user_id,),
        )
        .await
}

/// `db.query(Plugin).filter(Plugin.id.in_(plugin_ids))`.
async fn list_plugins_by_ids<M>(mysql: &M, ids: &[i64]) -> MysqlResult<Vec<PluginRow>>
where
    M: Mysql,
{
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(", ");
    mysql
        .fetch_all(
            format!("SELECT {PLUGIN_COLUMNS} FROM plugins WHERE plugins.id IN ({placeholders})"),
            ids.to_vec(),
        )
        .await
}

/// One eligible installed row: its stored document plus the integers the
/// source requires (`spec.pluginId`, `spec.releaseId`).
struct EligibleRow<'a> {
    installed: &'a InstalledKindRow,
    plugin_id: i64,
    release_id: i64,
}

/// Keep marketplace rows set to auto update with integer plugin/release IDs.
fn eligible_rows(rows: &[InstalledKindRow]) -> Vec<EligibleRow<'_>> {
    let mut eligible = Vec::new();
    for installed in rows {
        let Some(document) = installed.json.0.project::<InstalledDocument>() else {
            continue;
        };
        let Some(spec) = document.spec else {
            continue;
        };
        let source_ok = spec
            .source
            .as_ref()
            .map(|source| source.type_value.as_deref() == Some("marketplace"))
            .unwrap_or(false);
        let update_policy = spec.update_policy.as_deref();
        let plugin_id = spec.plugin_id.as_ref().and_then(Value::as_i64);
        let release_id = spec.release_id.as_ref().and_then(Value::as_i64);
        if source_ok
            && update_policy == Some("auto")
            && !spec.source_payload.as_ref().is_some_and(|payload| {
                payload["connectionBundle"] == Value::Bool(true)
                    || payload["builtinCloud"] == Value::Bool(true)
                    || !payload["confirmedRelease"].is_null()
            })
            && let (Some(plugin_id), Some(release_id)) = (plugin_id, release_id)
        {
            eligible.push(EligibleRow {
                installed,
                plugin_id,
                release_id,
            });
        }
    }
    eligible
}

/// Stored installed-plugin document shape (only the fields this endpoint
/// reads).
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct InstalledDocument {
    spec: Option<InstalledSpec>,
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct InstalledSpec {
    #[serde(rename = "pluginId")]
    plugin_id: Option<Value>,
    #[serde(rename = "releaseId")]
    release_id: Option<Value>,
    #[serde(rename = "updatePolicy")]
    update_policy: Option<String>,
    enabled: Option<Value>,
    #[serde(rename = "componentStates")]
    component_states: Option<Value>,
    #[serde(rename = "sourcePayload")]
    source_payload: Option<Value>,
    source: Option<InstalledSource>,
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct InstalledSource {
    #[serde(rename = "type")]
    type_value: Option<String>,
}

/// Preloaded user/namespace membership for one access pass
/// (`_UserPluginAccessContext`).
pub(super) struct AccessContext {
    namespace_ids: HashSet<String>,
    namespace_names: Vec<String>,
    namespace_names_by_id: HashMap<String, String>,
    external_plugin_ids: HashSet<i64>,
    external_entity_types: HashSet<String>,
}

/// `auto_update_batch`: the complete observable flow of the endpoint.
async fn auto_update_batch<M, R>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user_id: i64,
) -> MysqlResult<PluginAutoUpdateBatchResponse>
where
    M: Mysql,
    R: brz_redis::Redis,
{
    if redis.is_none() {
        return Err(coordination_error("plugin_write_unavailable"));
    }
    let installed_rows = mysql
        .with_transaction(async |tx| list_installed_kinds(tx, user_id).await)
        .await?;
    let Some(catalog) =
        load_auto_update_catalog(mysql, redis, resolvers, user_id, &installed_rows).await?
    else {
        return Ok(PluginAutoUpdateBatchResponse::empty());
    };
    let eligible = eligible_rows(&installed_rows);
    let pending = candidates(
        &eligible,
        &catalog.plugins_by_id,
        &catalog.releases_by_id,
        user_id,
        &catalog.grants_by_plugin_id,
        catalog.access_context.as_ref(),
    );
    if pending.is_empty() {
        return Ok(PluginAutoUpdateBatchResponse::empty());
    }
    super::plugin_sync_protocol::ensure_sync_state(mysql, redis, user_id).await?;
    let total = pending.len();
    let mut lease: Option<PluginWriteLease<'_, R>> = None;
    let mut selected = Vec::new();
    for (installed, _, _) in pending {
        match PluginWriteLease::acquire_names_wait(
            redis,
            user_id,
            vec![installed.name.clone()],
            std::time::Duration::ZERO,
        )
        .await
        {
            Ok(part) => {
                let part = part.for_installations(vec![installed.id]);
                if let Some(group) = lease.as_mut() {
                    group.include(part);
                } else {
                    lease = Some(part);
                }
                selected.push(installed.id);
                if selected.len() == AUTO_UPDATE_BATCH_SIZE {
                    break;
                }
            }
            Err(error)
                if super::write_coordination::plugin_write_error_code(&error)
                    == Some("plugin_write_busy") =>
            {
                continue;
            }
            Err(error) => {
                if let Some(group) = lease {
                    group.release().await;
                }
                return Err(error);
            }
        }
    }
    let Some(lease) = lease else {
        return Err(coordination_error("plugin_write_busy"));
    };
    let outcome = lease
        .within_budget(mysql.with_transaction(async |tx| {
            let revisions = lease.read_plugin_revisions(tx).await?;
            let mut current = list_installed_kinds(tx, user_id).await?;
            current.retain(|row| selected.contains(&row.id));
            let mut response = apply_auto_update_batch(tx, &catalog, &current, user_id).await?;
            if response.updated_count > 0 {
                let mut query = &mut *tx;
                super::plugin_sync_protocol::touch_desired_state(&mut query, user_id).await?;
            }
            lease.commit_plugin_revisions(tx, revisions).await?;
            response.remaining_count = total.saturating_sub(response.updated.len());
            Ok(response)
        }))
        .await
        .unwrap_or_else(|_| Err(coordination_error("plugin_write_lease_lost")));
    if matches!(
        &outcome,
        Ok(_) | Err(brz_mysql::MysqlError::InvalidQuery { .. })
    ) {
        lease.release().await;
    }
    outcome
}

struct AutoUpdateCatalog {
    plugins_by_id: HashMap<i64, PluginRow>,
    releases_by_id: HashMap<i64, PluginReleaseRow>,
    grants_by_plugin_id: HashMap<i64, Vec<ResourceMemberRow>>,
    access_context: Option<AccessContext>,
}

async fn load_auto_update_catalog<M, R>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user_id: i64,
    installed_rows: &[InstalledKindRow],
) -> MysqlResult<Option<AutoUpdateCatalog>>
where
    M: Mysql,
    R: brz_redis::Redis,
{
    let eligible = eligible_rows(installed_rows);
    if eligible.is_empty() {
        return Ok(None);
    }

    let plugin_ids = distinct_ids(eligible.iter().map(|row| row.plugin_id));
    let plugins = list_plugins_by_ids(mysql, &plugin_ids).await?;
    let plugins_by_id: HashMap<i64, PluginRow> = plugins
        .into_iter()
        .map(|plugin| (plugin.id, plugin))
        .collect();

    let mut release_ids = distinct_ids(eligible.iter().map(|row| row.release_id));
    for plugin in plugins_by_id.values() {
        if plugin.latest_release_id != 0 && !release_ids.contains(&plugin.latest_release_id) {
            release_ids.push(plugin.latest_release_id);
        }
    }
    let releases_by_id: HashMap<i64, PluginReleaseRow> =
        crate::plugins_marketplace::db::list_release_rows_by_ids_on(&mut &*mysql, &release_ids)
            .await?
            .into_iter()
            .map(|release| (release.id, release))
            .collect();

    let catalog_plugin_ids: Vec<i64> = plugins_by_id.keys().copied().collect();
    let grants_by_plugin_id =
        UserRepository::list_plugin_grants(mysql, &catalog_plugin_ids).await?;
    let access_context =
        load_access_context(mysql, redis, resolvers, user_id, &grants_by_plugin_id).await?;

    Ok(Some(AutoUpdateCatalog {
        plugins_by_id,
        releases_by_id,
        grants_by_plugin_id,
        access_context,
    }))
}

async fn apply_auto_update_batch<T: MysqlTransaction>(
    transaction: &mut T,
    catalog: &AutoUpdateCatalog,
    installed_rows: &[InstalledKindRow],
    user_id: i64,
) -> MysqlResult<PluginAutoUpdateBatchResponse> {
    let eligible = eligible_rows(installed_rows);
    let candidates = candidates(
        &eligible,
        &catalog.plugins_by_id,
        &catalog.releases_by_id,
        user_id,
        &catalog.grants_by_plugin_id,
        catalog.access_context.as_ref(),
    );

    let mut updated: Vec<PluginAutoUpdateItem> = Vec::new();
    for (installed, plugin, release) in candidates.iter().take(AUTO_UPDATE_BATCH_SIZE) {
        let current_spec = installed_document(installed).unwrap_or_default();
        let Some(from_release_id) = current_spec.release_id.as_ref().and_then(Value::as_i64) else {
            continue;
        };
        let payload = installed_payload(plugin, release, &current_spec);
        advance_installation(transaction, installed, payload, user_id).await?;
        updated.push(PluginAutoUpdateItem {
            installed_plugin_id: installed.id,
            plugin_id: plugin.id,
            from_release_id,
            to_release_id: release.id,
            version: release.version.clone(),
        });
    }

    let remaining_count = candidates.len().saturating_sub(updated.len());
    Ok(PluginAutoUpdateBatchResponse {
        updated_count: updated.len(),
        updated,
        remaining_count,
    })
}

/// Keep installation CAS independent of the account policy CAS: both writes
/// must succeed in the same transaction before its response can be committed.
async fn advance_installation<T: MysqlTransaction>(
    transaction: &mut T,
    installed: &InstalledKindRow,
    mut payload: Value,
    user_id: i64,
) -> MysqlResult<()> {
    let revision = business_revision(&installed.json.0.to_value())?;
    let write_revision =
        super::write_coordination::installation_write_revision(&installed.json.0.to_value())?;
    payload["spec"]["revision"] = Value::from(revision + 1);
    payload["spec"]["writeRevision"] = Value::from(write_revision);
    let execution = transaction
        .execute(
            "UPDATE kinds SET json=?, updated_at=NOW() WHERE kinds.id = ? \
             AND user_id = ? AND kind = 'InstalledPlugin' AND namespace = 'default' \
             AND name = ? AND is_active IS true AND \
             COALESCE(JSON_EXTRACT(json, '$.spec.revision'), 0) = ? AND \
             COALESCE(JSON_EXTRACT(json, '$.spec.writeRevision'), 0) = ?",
            (
                serde_json::to_string(&payload).expect("payload serializes"),
                installed.id,
                user_id,
                installed.name.as_str(),
                revision,
                write_revision,
            ),
        )
        .await?;
    if execution.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

/// Select accessible published plugins with a ready, scanned newer release.
fn candidates<'a>(
    eligible: &'a [EligibleRow<'a>],
    plugins_by_id: &'a HashMap<i64, PluginRow>,
    releases_by_id: &'a HashMap<i64, PluginReleaseRow>,
    user_id: i64,
    grants_by_plugin_id: &'a HashMap<i64, Vec<ResourceMemberRow>>,
    access_context: Option<&'a AccessContext>,
) -> Vec<(&'a InstalledKindRow, &'a PluginRow, &'a PluginReleaseRow)> {
    let mut candidates = Vec::new();
    for row in eligible {
        let Some(plugin) = plugins_by_id.get(&row.plugin_id) else {
            continue;
        };
        let Some(current_release) = releases_by_id.get(&row.release_id) else {
            continue;
        };
        let grants = grants_by_plugin_id
            .get(&plugin.id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if current_release.plugin_id != row.plugin_id
            || plugin.status != "published"
            || plugin.latest_release_id == 0
            || plugin.latest_release_id == row.release_id
            || !can_access_plugin(plugin, Some(user_id), grants, access_context)
        {
            continue;
        }
        let Some(release) = releases_by_id.get(&plugin.latest_release_id) else {
            continue;
        };
        if release.plugin_id == plugin.id
            && release.status == "ready"
            && release.scan_status == "passed"
            && release.scan_report_json.0.to_value()["connectionBundle"] != Value::Bool(true)
        {
            candidates.push((row.installed, plugin, release));
        }
    }
    candidates
}

fn distinct_ids(values: impl Iterator<Item = i64>) -> Vec<i64> {
    let mut ids = Vec::new();
    for value in values {
        if !ids.contains(&value) {
            ids.push(value);
        }
    }
    ids
}

fn installed_document(row: &InstalledKindRow) -> Option<InstalledSpec> {
    row.json
        .0
        .project::<InstalledDocument>()
        .and_then(|doc| doc.spec)
}

/// `_can_access_plugin`: public plugins are open; the owner always has
/// access; an empty grant set falls back to plain workspace visibility;
/// otherwise direct-user, namespace-membership and registered external-entity
/// grants decide.
pub(super) fn can_access_plugin(
    plugin: &PluginRow,
    user_id: Option<i64>,
    grants: &[ResourceMemberRow],
    access_context: Option<&AccessContext>,
) -> bool {
    if plugin.visibility == "public" {
        return true;
    }
    let Some(user_id) = user_id else {
        return false;
    };
    if plugin.owner_user_id == user_id {
        return true;
    }
    if grants.is_empty() {
        return plugin.visibility == "workspace";
    }
    if grants
        .iter()
        .any(|grant| grant.entity_type == "user" && grant.entity_id == user_id.to_string())
    {
        return true;
    }
    let granted_namespace_ids: HashSet<&str> = grants
        .iter()
        .filter(|grant| grant.entity_type == "namespace")
        .map(|grant| grant.entity_id.as_str())
        .collect();
    let Some(access_context) = access_context else {
        return false;
    };
    let has_external_grant = grants.iter().any(|grant| {
        access_context
            .external_entity_types
            .contains(&grant.entity_type)
    });
    if granted_namespace_ids.is_empty() && !has_external_grant {
        return false;
    }
    if access_context.external_plugin_ids.contains(&plugin.id) {
        return true;
    }
    if granted_namespace_ids.is_empty() {
        return false;
    }
    if granted_namespace_ids
        .iter()
        .any(|namespace_id| access_context.namespace_ids.contains(*namespace_id))
    {
        return true;
    }
    if access_context.namespace_names.is_empty() {
        return false;
    }
    let granted_names: Vec<&str> = granted_namespace_ids
        .iter()
        .filter_map(|namespace_id| {
            access_context
                .namespace_names_by_id
                .get(*namespace_id)
                .map(String::as_str)
        })
        .collect();
    access_context.namespace_names.iter().any(|member_name| {
        granted_names.iter().any(|granted_name| {
            member_name == granted_name || member_name.starts_with(&format!("{granted_name}/"))
        })
    })
}

/// Load the access catalog before pinning the auto-update write transaction.
async fn load_access_context<M: Mysql, R: brz_redis::Redis>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user_id: i64,
    grants_by_plugin_id: &HashMap<i64, Vec<ResourceMemberRow>>,
) -> MysqlResult<Option<AccessContext>> {
    load_access_context_on(&mut &*mysql, redis, resolvers, user_id, grants_by_plugin_id).await
}

pub(super) async fn load_access_context_on<Q, R>(
    mysql: &mut Q,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user_id: i64,
    grants_by_plugin_id: &HashMap<i64, Vec<ResourceMemberRow>>,
) -> MysqlResult<Option<AccessContext>>
where
    Q: MysqlExecutor + crate::permissions::EntityQuery,
    R: brz_redis::Redis,
{
    let user_namespaces = UserRepository::list_user_namespaces_on(mysql, user_id).await?;
    let mut granted_namespace_ids: Vec<i64> = Vec::new();
    for grant in grants_by_plugin_id.values().flatten() {
        if grant.entity_type != "namespace"
            || grant.entity_id.is_empty()
            || !grant.entity_id.bytes().all(|byte| byte.is_ascii_digit())
        {
            continue;
        }
        if let Ok(namespace_id) = grant.entity_id.parse()
            && !granted_namespace_ids.contains(&namespace_id)
        {
            granted_namespace_ids.push(namespace_id);
        }
    }
    let namespace_rows =
        UserRepository::list_namespaces_by_ids_on(mysql, &granted_namespace_ids).await?;

    let external_entity_types: HashSet<String> =
        resolvers.external_types().map(ToOwned::to_owned).collect();
    let mut external_plugin_ids = HashSet::new();
    for entity_type in &external_entity_types {
        if !grants_by_plugin_id
            .values()
            .flatten()
            .any(|grant| grant.entity_type == *entity_type && !grant.entity_id.is_empty())
        {
            continue;
        }
        let entity_ids = wegent_access::entity_resources::distinct_entity_resource_ids_on(
            mysql,
            "Plugin",
            entity_type,
        )
        .await?;
        if entity_ids.is_empty() {
            continue;
        }
        let matched = resolvers
            .match_bindings_on(
                mysql,
                redis,
                user_id,
                entity_type,
                &entity_ids,
                ResolutionPurpose::ResourceAccess,
            )
            .await?;
        external_plugin_ids.extend(
            wegent_access::entity_resources::resource_ids_by_entity_ids_on(
                mysql,
                "Plugin",
                entity_type,
                &matched,
            )
            .await?,
        );
    }

    Ok(Some(AccessContext {
        namespace_ids: user_namespaces
            .iter()
            .map(|row: &NamespaceRow| row.id.to_string())
            .collect(),
        namespace_names: user_namespaces.iter().map(|row| row.name.clone()).collect(),
        namespace_names_by_id: namespace_rows
            .iter()
            .map(|row| (row.id.to_string(), row.name.clone()))
            .collect(),
        external_plugin_ids,
        external_entity_types,
    }))
}

/// `marketplace_name_for_visibility` (`plugin_marketplace_identity.py`).
pub(super) fn marketplace_name_for_visibility(visibility: &str) -> &'static str {
    match visibility {
        "personal" => "wework-personal",
        "public" => "wework",
        _ => "wegent",
    }
}

/// `_source_provider`.
pub(super) fn source_provider(plugin: &PluginRow) -> &'static str {
    if plugin.source_provider == "codex" {
        "codex"
    } else if plugin.source_type == "submission" {
        "user"
    } else {
        "wegent"
    }
}

/// `_source_label`.
pub(super) fn source_label(plugin: &PluginRow) -> &'static str {
    if plugin.source_provider == "codex" {
        "Codex 官方 · Wework 镜像"
    } else if plugin.visibility == "personal" {
        "个人插件"
    } else if plugin.source_type == "submission" {
        "社区插件"
    } else {
        "Wegent 官方"
    }
}

/// `installed_plugin_kind_name`: `"{slug[:89]}-{sha256('{ns}:{slug}')[:10]}"`.
pub(super) fn kind_name(catalog_namespace: &str, slug: &str) -> String {
    hashed_kind_name(slug, &format!("{catalog_namespace}:{slug}"))
}

/// Before catalog namespaces, marketplace installations hashed only the slug.
pub(super) fn legacy_kind_name(slug: &str) -> String {
    hashed_kind_name(slug, slug)
}

fn hashed_kind_name(slug: &str, identity: &str) -> String {
    let hex = format!("{:x}", Sha256::digest(identity.as_bytes()));
    let prefix: String = slug.chars().take(89).collect();
    format!("{prefix}-{}", &hex[..10])
}

/// Match the first declaration accepted by the package parser, before deduping.
fn manifest_connector_slug(item: &Value) -> Option<String> {
    let item_slug = item
        .get("slug")
        .filter(|value| python_truthy(value))
        .map(python_str)
        .unwrap_or_default();
    let policy = item
        .get("authPolicy")
        .filter(|value| python_truthy(value))
        .map(python_str)
        .unwrap_or_else(|| "optional".to_owned());
    matches!(policy.as_str(), "on_install" | "on_use" | "optional")
        .then(|| python_strip(&item_slug).to_owned())
}

pub(super) fn apply_manifest_account_auth(components: &mut Value, manifest: &Value) -> bool {
    // Historical scans omitted accountAuth. The immutable target manifest is
    // authoritative, including when a release removes an auth declaration.
    let Some(connectors) = components
        .get_mut("connectors")
        .and_then(Value::as_array_mut)
    else {
        return false;
    };
    let mut by_slug = HashMap::new();
    for item in manifest["connectors"].as_array().into_iter().flatten() {
        if let Some(slug) = manifest_connector_slug(item) {
            by_slug
                .entry(slug)
                .or_insert_with(|| item.get("accountAuth").filter(|value| !value.is_null()));
        }
    }
    let mut changed = false;
    for connector in connectors.iter_mut().filter_map(Value::as_object_mut) {
        let account_auth = connector
            .get("slug")
            .and_then(Value::as_str)
            .and_then(|slug| by_slug.get(slug.trim()).copied().flatten());
        if connector.get("accountAuth") == account_auth {
            continue;
        }
        changed = true;
        if let Some(account_auth) = account_auth {
            connector.insert("accountAuth".to_owned(), account_auth.clone());
        } else {
            connector.remove("accountAuth");
        }
    }
    changed
}

/// `_component_states`: `{prefix:name: true}` over the scan report's component
/// lists.
pub(super) fn component_states(components: &Value) -> Value {
    let mut states = serde_json::Map::new();
    for (key, prefix) in [
        ("skills", "skill"),
        ("commands", "command"),
        ("agents", "agent"),
        ("hooks", "hook"),
        ("mcps", "mcp"),
        ("lsps", "lsp"),
        ("monitors", "monitor"),
        ("bins", "bin"),
    ] {
        let Some(items) = components.get(key).and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            if let Some(name) = item.get("name").and_then(Value::as_str)
                && !name.is_empty()
            {
                states.insert(format!("{prefix}:{name}"), Value::Bool(true));
            }
        }
    }
    Value::Object(states)
}

/// `plugin_release_components.components_with_manifest_account_auth`.
///
/// Historical scan reports omitted accountAuth. The immutable target manifest
/// is authoritative, including when a release removes an auth declaration.
pub(super) fn components_with_manifest_account_auth(
    scan_report: &Value,
    manifest: &Value,
) -> Value {
    let mut components = scan_report
        .get("components")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    apply_manifest_account_auth(&mut components, manifest);
    components
}

/// Build the advanced release document while preserving its runtime preferences.
fn installed_payload(
    plugin: &PluginRow,
    release: &PluginReleaseRow,
    current: &InstalledSpec,
) -> Value {
    let scan_report = release.scan_report_json.0.to_value();
    let mut components = scan_report
        .get("components")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    apply_manifest_account_auth(&mut components, &release.manifest_json.0.to_value());
    let interface = release.interface_json.0.to_value();

    let mut spec = serde_json::Map::new();
    spec.insert(
        "source".to_string(),
        serde_json::json!({
            "type": "marketplace",
            "providerKey": "wegent-market",
            "pluginKey": plugin.name,
            "catalogItemId": plugin.id.to_string(),
            "marketplace": marketplace_name_for_visibility(&plugin.visibility),
        }),
    );
    spec.insert("origin".to_string(), Value::String("market".to_string()));
    spec.insert("pluginId".to_string(), Value::from(plugin.id));
    spec.insert("releaseId".to_string(), Value::from(release.id));
    spec.insert(
        "desiredVersion".to_string(),
        Value::String(release.version.clone()),
    );
    spec.insert(
        "sourceProvider".to_string(),
        Value::String(source_provider(plugin).to_string()),
    );
    spec.insert(
        "sourceLabel".to_string(),
        Value::String(source_label(plugin).to_string()),
    );
    spec.insert(
        "visibility".to_string(),
        Value::String(plugin.visibility.clone()),
    );
    spec.insert(
        "displayName".to_string(),
        Value::String(plugin.display_name.clone()),
    );
    let description = if plugin.summary.is_empty() {
        plugin.description_md.clone()
    } else {
        plugin.summary.clone()
    };
    spec.insert("description".to_string(), Value::String(description));
    spec.insert(
        "version".to_string(),
        Value::String(release.version.clone()),
    );
    spec.insert(
        "installState".to_string(),
        Value::String("installed".to_string()),
    );
    spec.insert("manifest".to_string(), release.manifest_json.0.to_value());
    spec.insert("components".to_string(), components);
    spec.insert(
        "interface".to_string(),
        if interface.is_null() {
            Value::Null
        } else {
            interface
        },
    );
    spec.insert(
        "packageRef".to_string(),
        serde_json::json!({
            "storageKey": release.storage_key,
            "checksum": format!("sha256:{}", release.sha256),
            "sizeBytes": release.size_bytes,
        }),
    );
    let mut source_payload = current
        .source_payload
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    source_payload.insert("releaseId".to_string(), Value::from(release.id));
    spec.insert("sourcePayload".to_string(), Value::Object(source_payload));

    // Preserve runtime preferences and legacy defaults: enabled defaults true,
    // `componentStates` falsy-to-`{}`, and `updatePolicy` restricted to
    // `manual`/`auto` (default `auto`).
    spec.insert(
        "enabled".to_string(),
        Value::Bool(current.enabled.as_ref().map(truthy).unwrap_or(true)),
    );
    let component_states = current
        .component_states
        .clone()
        .filter(truthy)
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    spec.insert("componentStates".to_string(), component_states);
    let update_policy = match current.update_policy.as_deref() {
        Some("manual") | Some("auto") => current.update_policy.clone().unwrap_or_default(),
        _ => "auto".to_string(),
    };
    spec.insert("updatePolicy".to_string(), Value::String(update_policy));

    serde_json::json!({
        "apiVersion": "agent.wecode.io/v1",
        "kind": "InstalledPlugin",
        "metadata": {
            "name": kind_name(&plugin.catalog_namespace, &plugin.slug),
            "namespace": "default",
        },
        "spec": Value::Object(spec),
        "status": { "state": "PendingSync" },
    })
}

/// Reuse the marketplace release projection for server-created default installs.
pub(super) fn release_payload(
    plugin: &PluginRow,
    release: &PluginReleaseRow,
    current: Option<&Value>,
) -> Value {
    let spec = current
        .and_then(|doc| doc.get("spec"))
        .and_then(|spec| serde_json::from_value(spec.clone()).ok())
        .unwrap_or_default();
    installed_payload(plugin, release, &spec)
}

/// Python truthiness for a stored JSON scalar (`bool(value)`).
use brz_json::adapters::python_truthy as truthy;

#[cfg(test)]
#[path = "auto_update_tests.rs"]
pub(super) mod tests;

#[cfg(test)]
#[path = "auto_update_mysql_tests.rs"]
mod auto_update_mysql_tests;
