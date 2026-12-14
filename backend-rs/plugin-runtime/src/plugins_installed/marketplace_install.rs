// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/plugins/marketplace/{marketplace_id}/install`.
//!
//! Source: `app/api/endpoints/installed_plugins.py::install_marketplace_plugin`.
//! A `delivery_mode=local_pull_v1` request takes the opt-in account-transaction
//! branch: `plugin_local_sync.validate_local_request` ->
//! `run_plugin_operation(mutate_local_plugin, action="install")` ->
//! `plugin_marketplace_service.install(commit=False)` plus the `PluginSyncState`
//! local-intent write. Every other request keeps the legacy branch:
//! `install(commit=True)` then `enrich_installed_list`.
//!
//! The recorded request for this endpoint re-delivers an operation id that the
//! account's `PluginSyncState.localIntents` already holds, so the local branch
//! resolves to `_current_result` and the current installed plugin, without
//! mutating anything. The idempotent read order mirrors the source exactly:
//! the `@operation:{instance}:{operation}` revision read, the state CAS read,
//! and the `_current_result` kind-by-id read.

use brz_http_server::{HttpResponse, StatusCode};
use brz_mysql::{
    FromMysqlRow, MysqlError, MysqlIsolationLevel, MysqlResult, MysqlTransactionOptions,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::PluginState;
use crate::http_compat::FastApiError;
use crate::plugins_marketplace::db::{
    InstalledKindRow, KIND_COLUMNS, PLUGIN_COLUMNS, PluginReleaseRow, PluginRow, RELEASE_COLUMNS,
};
use wegent_backend_persistence::mysql_query::MysqlQuery;

use super::auth;
use super::catalog_reconcile::plugin_can_access;
use super::kind_to_item;
use super::plugin_sync_protocol::{PluginSyncState, lock_plugin_sync_state};
use super::write_coordination::{PluginWriteLease, coordination_error, http_error};

/// `plugin_local_sync.LOCAL_DELIVERY_MODE`.
const LOCAL_DELIVERY_MODE: &str = "local_pull_v1";
/// `plugin_marketplace_service._kind` source type for a marketplace install.
const MARKETPLACE: &str = "marketplace";

/// `SELECT id, json ...: read_plugin_revisions(@operation:{instance}:{operation})`.
///
/// The source's `read_plugin_revisions` issues `select(Kind.id, Kind.json)`
/// without aliases; an empty result is valid for the operation lease name.
const OPERATION_REVISIONS_QUERY: &str = "SELECT kinds.id, kinds.json FROM kinds \
     WHERE kinds.user_id = ? AND kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default' \
     AND kinds.name = ?";

/// `_load_installed_kinds_by_plugin_id`: every `InstalledPlugin` row, active or
/// not, so a reinstall can reclaim an inactive canonical install.
const INSTALLED_KINDS_QUERY: &str = "SELECT {cols} FROM kinds WHERE kinds.user_id = ? AND \
     kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default'";

/// `_find_installed_kind_by_name`'s ordered read.
const INSTALLED_BY_NAME_QUERY: &str = "SELECT {cols} FROM kinds WHERE kinds.user_id = ? AND \
     kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default' AND kinds.name = ? \
     ORDER BY kinds.is_active DESC, kinds.id ASC LIMIT 1";

/// `_current_result`'s kind-by-id read.
const CURRENT_RESULT_QUERY: &str = "SELECT {cols} FROM kinds WHERE kinds.id = ? AND \
     kinds.user_id = ? AND kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default'";

/// `db.get(Plugin, id)`.
const PLUGIN_BY_ID_QUERY: &str = "SELECT {cols} FROM plugins WHERE plugins.id = ?";

/// `db.get(PluginRelease, id)`.
const RELEASE_BY_ID_QUERY: &str = "SELECT {cols} FROM plugin_releases WHERE plugin_releases.id = ?";

/// `db.add(Kind(...))` for a first install.
const INSERT_INSTALLED_QUERY: &str = "INSERT INTO kinds (user_id, kind, name, namespace, json, \
     is_active, created_at, updated_at) VALUES (?, 'InstalledPlugin', ?, 'default', ?, true, now(), now())";

/// `app/api/endpoints/installed_plugins.py::PLUGIN_UPLOAD_CHUNK_SIZE_BYTES`
/// has no bearing on this path, but the response headers are fixed strings.
const HEADER_DELIVERY_MODE: &str = "X-Plugin-Delivery-Mode";
const HEADER_OPERATION_ID: &str = "X-Plugin-Operation-Id";
const HEADER_INTENT_ORDER: &str = "X-Plugin-Intent-Order";

/// Query parameters of `install_marketplace_plugin`.
struct InstallParams {
    release_id: Option<i64>,
    device_id: Option<String>,
    source_device_id: Option<String>,
    delivery_mode: Option<String>,
    local_instance_id: Option<String>,
    local_intent_order: Option<i64>,
    operation_id: Option<String>,
    restore_deleted: bool,
}

/// POST /api/plugins/marketplace/{marketplace_id}/install.
#[brz_http_server::post("/api/plugins/marketplace/:marketplace_id/install")]
#[allow(
    clippy::too_many_arguments,
    reason = "The route macro extracts each named POST field individually."
)]
async fn install_marketplace_plugin(
    #[inject(state)] state: &PluginState,
    #[auth] user: auth::InstalledPluginsUser,
    marketplace_id: i64,
    release_id: Option<i64>,
    device_id: Option<String>,
    source_device_id: Option<String>,
    delivery_mode: Option<String>,
    local_instance_id: Option<String>,
    local_intent_order: Option<i64>,
    operation_id: Option<String>,
    restore_deleted: Option<bool>,
) -> Result<HttpResponse<Value>, FastApiError> {
    let params = InstallParams {
        release_id,
        device_id,
        source_device_id,
        delivery_mode,
        local_instance_id,
        local_intent_order,
        operation_id,
        restore_deleted: restore_deleted.unwrap_or(false),
    };
    if validate_local_request(
        params.delivery_mode.as_deref(),
        params.local_instance_id.as_deref(),
        params.operation_id.as_deref(),
    )? {
        local_install(state, &user, marketplace_id, &params).await
    } else {
        legacy_install(state, &user, marketplace_id, &params).await
    }
}

/// `plugin_local_sync.validate_local_request`.
///
/// Returns `false` when no delivery mode is set (legacy request). A known local
/// delivery mode requires identifiers and returns `true`; any other mode or an
/// invalid identity is the source's `422`.
fn validate_local_request(
    mode: Option<&str>,
    instance: Option<&str>,
    operation: Option<&str>,
) -> Result<bool, FastApiError> {
    let Some(mode) = mode else {
        return Ok(false);
    };
    if mode != LOCAL_DELIVERY_MODE {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "LOCAL_SYNC_PROTOCOL_UNSUPPORTED",
        ));
    }
    if !(instance.is_some_and(valid_identifier) && operation.is_some_and(valid_identifier)) {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_LOCAL_SYNC_IDENTITY",
        ));
    }
    Ok(true)
}

/// `_IDENTIFIER.fullmatch` over `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`.
fn valid_identifier(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.:-".contains(byte))
}

/// One `PluginSyncState.localIntents[instance][installed_id]` slot.
#[derive(Debug, Clone)]
struct LocalIntent {
    installed_id: i64,
    installed_revision: i64,
    action: String,
    request_hash: String,
}

/// `plugin_local_sync._lookup_operation`.
///
/// A `localIntents[instance]` entry that is not an object, or two slots that
/// carry the same operation id, are the source's `409 plugin_write_conflict`.
fn lookup_operation(
    state: &Value,
    instance: &str,
    operation: &str,
) -> MysqlResult<Option<LocalIntent>> {
    let slots = state
        .get("spec")
        .and_then(|spec| spec.get("localIntents"))
        .and_then(|intents| intents.get(instance))
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));
    let Value::Object(slots) = slots else {
        return Err(coordination_error("plugin_write_conflict"));
    };
    let mut found: Vec<LocalIntent> = Vec::new();
    for slot in slots.values() {
        if slot.get("operationId").and_then(Value::as_str) != Some(operation) {
            continue;
        }
        let installed_id = slot
            .get("installedId")
            .and_then(Value::as_i64)
            .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
        let installed_revision = slot
            .get("installedRevision")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let action = slot
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| coordination_error("plugin_write_conflict"))?
            .to_string();
        let request_hash = slot
            .get("requestHash")
            .and_then(Value::as_str)
            .ok_or_else(|| coordination_error("plugin_write_conflict"))?
            .to_string();
        found.push(LocalIntent {
            installed_id,
            installed_revision,
            action,
            request_hash,
        });
    }
    if found.len() > 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(found.pop())
}

/// `plugin_local_sync._current_result`.
async fn current_result<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
    slot: &LocalIntent,
) -> MysqlResult<Option<Value>> {
    let row: Option<InstalledKindRow> = query
        .fetch_optional(
            CURRENT_RESULT_QUERY.replace("{cols}", KIND_COLUMNS),
            (slot.installed_id, user_id),
        )
        .await?;
    let Some(row) = row else {
        return Err(coordination_error("INTENT_SUPERSEDED"));
    };
    let json = row.json.0.to_value();
    let revision = json
        .get("spec")
        .and_then(|spec| spec.get("revision"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if revision != slot.installed_revision {
        return Err(coordination_error("INTENT_SUPERSEDED"));
    }
    if slot.action == "uninstall" {
        if row.is_active {
            return Err(coordination_error("INTENT_SUPERSEDED"));
        }
        return Ok(None);
    }
    if !row.is_active {
        return Err(coordination_error("INTENT_SUPERSEDED"));
    }
    Ok(kind_to_item(&super::KindRow { id: row.id, json }))
}

/// The outcome of resolving a local install operation.
enum LocalResolution {
    /// The operation was already recorded; this is the source's
    /// `_replay_operation` -> `_current_result` short circuit.
    Replayed(Option<Value>),
    /// The operation is new; the caller runs the fresh-install mutation.
    Fresh(PluginSyncState),
}

/// The idempotent read sequence of `mutate_local_plugin` before any new work:
/// the operation lease revision read, the state CAS read, and, when the
/// operation already exists, `_current_result`.
async fn resolve_operation<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
    op_name: &str,
    instance: &str,
    operation: &str,
    request_hash: &str,
) -> MysqlResult<LocalResolution> {
    #[derive(FromMysqlRow)]
    struct RevisionRow {
        #[allow(dead_code)]
        id: i64,
        #[allow(dead_code)]
        json: Value,
    }
    // `_acquire_plugin_write_lock`: read_plugin_revisions(name) may be empty for
    // the `@operation:` scope and must not fail there.
    let _rows: Vec<RevisionRow> = query
        .fetch_all(OPERATION_REVISIONS_QUERY, (user_id, op_name))
        .await?;
    let state = lock_plugin_sync_state(query, user_id).await?;
    match lookup_operation(&state.json, instance, operation)? {
        Some(slot) => {
            if slot.request_hash != request_hash {
                return Err(coordination_error("IDEMPOTENCY_CONFLICT"));
            }
            Ok(LocalResolution::Replayed(
                current_result(query, user_id, &slot).await?,
            ))
        }
        None => Ok(LocalResolution::Fresh(state)),
    }
}

/// The local-pull branch of `install_marketplace_plugin`.
async fn local_install(
    state: &PluginState,
    user: &auth::InstalledPluginsUser,
    marketplace_id: i64,
    params: &InstallParams,
) -> Result<HttpResponse<Value>, FastApiError> {
    let user_id = user.id;
    let instance = params
        .local_instance_id
        .as_deref()
        .expect("local request has an instance id");
    let operation = params
        .operation_id
        .as_deref()
        .expect("local request has an operation id");
    let intent_order = params.local_intent_order.ok_or_else(|| {
        FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_LOCAL_INTENT_ORDER",
        )
    })?;
    if intent_order <= 0 {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_LOCAL_INTENT_ORDER",
        ));
    }
    if let Some(source_device_id) = params.source_device_id.as_deref()
        && !valid_identifier(source_device_id)
    {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_SOURCE_DEVICE_ID",
        ));
    }
    let request_hash = request_hash(
        "install",
        marketplace_id,
        params.release_id,
        params.restore_deleted,
        intent_order,
    );
    let op_name = format!("@operation:{instance}:{operation}");

    // The operation lease serializes one device operation id across devices.
    let lease =
        PluginWriteLease::acquire_names(state.redis.as_ref(), user_id, vec![op_name.clone()])
            .await
            .map_err(http_error)?;

    let mysql = state.mysql.clone();
    let redis = state.redis.clone();
    let resolvers = state.entity_resolvers.clone();
    let restore_deleted = params.restore_deleted;
    let release_id = params.release_id;
    let source_device_id = params.source_device_id.clone();
    let op_name_for_tx = op_name.clone();
    let instance = instance.to_string();
    let operation = operation.to_string();
    let request_hash_for_tx = request_hash.clone();

    let outcome = mysql
        .with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |tx| {
                let mut query = &mut *tx;
                match resolve_operation(
                    &mut query,
                    user_id,
                    &op_name_for_tx,
                    &instance,
                    &operation,
                    &request_hash_for_tx,
                )
                .await?
                {
                    LocalResolution::Replayed(plugin) => Ok(plugin),
                    LocalResolution::Fresh(state_doc) => {
                        fresh_install(
                            &mut query,
                            redis.as_ref(),
                            &resolvers,
                            user_id,
                            marketplace_id,
                            release_id,
                            restore_deleted,
                            &instance,
                            &operation,
                            intent_order,
                            &request_hash_for_tx,
                            &state_doc,
                            source_device_id.as_deref(),
                        )
                        .await
                    }
                }
            },
        )
        .await;
    lease.release().await;

    let plugin = outcome.map_err(map_local_error)?.ok_or_else(|| {
        // `install` always returns the installed plugin; an uninstall action can
        // not reach this endpoint.
        FastApiError::unhandled()
    })?;

    let mut response = HttpResponse::new(json!({"plugin": plugin, "sync": Value::Null}));
    response = response
        .header(HEADER_DELIVERY_MODE, LOCAL_DELIVERY_MODE)
        .expect("static header");
    response = response
        .header(HEADER_OPERATION_ID, operation.as_str())
        .expect("operation id is an ASCII identifier");
    response = response
        .header(HEADER_INTENT_ORDER, &intent_order.to_string())
        .expect("intent order renders as a header value");
    Ok(response)
}

/// `mutate_local_plugin`'s new-operation path for `action="install"`.
///
/// Repairs stale catalog references, fences the intent order, installs the
/// plugin without committing, records the local intent and commits the whole
/// transaction, exactly like the source's single session.
#[allow(clippy::too_many_arguments)]
async fn fresh_install<Q, R>(
    query: &mut Q,
    redis: Option<&R>,
    resolvers: &crate::permissions::EntityResolvers<R>,
    user_id: i64,
    marketplace_id: i64,
    release_id: Option<i64>,
    restore_deleted: bool,
    instance: &str,
    operation: &str,
    intent_order: i64,
    request_hash: &str,
    state_doc: &PluginSyncState,
    source_device_id: Option<&str>,
) -> MysqlResult<Option<Value>>
where
    Q: MysqlQuery + crate::permissions::EntityQuery,
    R: brz_redis::Redis,
{
    let _ = source_device_id;
    let _ = restore_deleted;
    guard_existing_intent(
        query,
        user_id,
        instance,
        marketplace_id,
        intent_order,
        false,
    )
    .await?;
    super::catalog_reconcile::reconcile_installed_catalog_refs(
        query, redis, resolvers, user_id, None,
    )
    .await?;
    let installed =
        install_on(query, resolvers, user_id, marketplace_id, release_id, false).await?;
    let installed_id = installed
        .get("metadata")
        .and_then(|metadata| metadata.get("labels"))
        .and_then(|labels| labels.get("id"))
        .and_then(Value::as_str)
        .and_then(|id| id.parse::<i64>().ok())
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    guard_existing_intent(query, user_id, instance, installed_id, intent_order, true).await?;

    // Write the local-intent slot into the account state and commit.
    let mut document = state_doc.json.clone();
    let root = document
        .as_object_mut()
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    let spec = root
        .entry("spec".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    let intents = spec
        .entry("localIntents".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    let local = intents
        .entry(instance.to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    let row_revision = installed
        .get("spec")
        .and_then(|spec| spec.get("revision"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let slot = json!({
        "operationId": operation,
        "requestHash": request_hash,
        "installedId": installed_id,
        "intentOrder": intent_order,
        "installedRevision": row_revision,
        "action": "install",
    });
    local.insert(installed_id.to_string(), slot);
    super::plugin_sync_protocol::write_sync_state_document(
        query,
        state_doc.id,
        user_id,
        &crate::json_compat::python_json_value(&document),
        true,
    )
    .await?;
    Ok(Some(installed))
}

/// `_guard_existing_intent` for `action="install"`: resolve the owned
/// installation for this catalog plugin and fence its intent order.
async fn guard_existing_intent<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
    instance: &str,
    plugin_id: i64,
    order: i64,
    advance: bool,
) -> MysqlResult<()> {
    let installed = find_installed(query, user_id, plugin_id).await?;
    let Some(installed) = installed else {
        return Ok(());
    };
    guard_intent_order(query, user_id, instance, installed.id, order, advance).await
}

/// `_guard_intent_order`.
async fn guard_intent_order<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
    instance: &str,
    installed_id: i64,
    order: i64,
    advance: bool,
) -> MysqlResult<()> {
    let state = lock_plugin_sync_state(query, user_id).await?;
    let orders = state
        .json
        .get("spec")
        .and_then(|spec| spec.get("localIntentOrders"))
        .and_then(|orders| orders.get(instance))
        .and_then(Value::as_object);
    let orders = match orders {
        Some(orders) => orders.clone(),
        None => Map::new(),
    };
    if orders.values().any(|value| !value.is_i64()) {
        return Err(coordination_error("plugin_write_conflict"));
    }
    let previous = orders
        .get(&installed_id.to_string())
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if previous < 0 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    if order <= previous {
        return Err(coordination_error("INTENT_SUPERSEDED"));
    }
    if !advance {
        return Ok(());
    }
    let mut document = state.json.clone();
    let root = document
        .as_object_mut()
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    let spec = root
        .entry("spec".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    let orders = spec
        .entry("localIntentOrders".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    let local = orders
        .entry(instance.to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    local.insert(installed_id.to_string(), Value::from(order));
    super::plugin_sync_protocol::write_sync_state_document(
        query,
        state.id,
        user_id,
        &crate::json_compat::python_json_value(&document),
        true,
    )
    .await
}

/// `plugin_marketplace_service._find_installed`: the owned installation for a
/// catalog plugin id, preferring an active row.
async fn find_installed<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
    plugin_id: i64,
) -> MysqlResult<Option<InstalledKindRow>> {
    let rows: Vec<InstalledKindRow> = query
        .fetch_all(
            INSTALLED_KINDS_QUERY.replace("{cols}", KIND_COLUMNS),
            (user_id,),
        )
        .await?;
    let mut selected: Option<InstalledKindRow> = None;
    for row in rows {
        let json = row.json.0.to_value();
        if plugin_id_of(&json) != Some(plugin_id) {
            continue;
        }
        match &selected {
            Some(current) if current.is_active => {}
            Some(_) => {
                if row.is_active {
                    selected = Some(row);
                }
            }
            None => selected = Some(row),
        }
    }
    Ok(selected)
}

/// `spec.pluginId` when it is an integer, else a digit `source.catalogItemId`.
fn plugin_id_of(json: &Value) -> Option<i64> {
    let spec = json.get("spec")?;
    if let Some(plugin_id) = spec.get("pluginId").and_then(Value::as_i64) {
        return Some(plugin_id);
    }
    let catalog_item_id = spec
        .get("source")
        .and_then(|source| source.get("catalogItemId"))
        .and_then(Value::as_str)?;
    if catalog_item_id.is_empty() || !catalog_item_id.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    catalog_item_id.parse().ok()
}

/// `plugin_marketplace_service.install(commit=...)` without the reconcile step
/// (callers own reconcile). Returns the `InstalledPlugin` model document.
async fn install_on<Q, R>(
    query: &mut Q,
    resolvers: &crate::permissions::EntityResolvers<R>,
    user_id: i64,
    plugin_id: i64,
    release_id: Option<i64>,
    _restore_deleted: bool,
) -> MysqlResult<Value>
where
    Q: MysqlQuery + crate::permissions::EntityQuery,
    R: brz_redis::Redis,
{
    let table = plugin_row(query, plugin_id).await?;
    let Some(mut plugin) = table else {
        return Err(coordination_error("MARKETPLACE_PLUGIN_NOT_FOUND"));
    };
    let name = super::auto_update::kind_name(&plugin.catalog_namespace, &plugin.slug);
    let existing = match find_installed(query, user_id, plugin_id).await? {
        Some(existing) => Some(existing),
        None => find_installed_by_name(query, user_id, &name).await?,
    };
    plugin = published_plugin(query, resolvers, user_id, &plugin).await?;
    let release = installable_release(query, &plugin, release_id).await?;
    let payload = if existing.as_ref().is_some_and(|row| row.is_active) {
        installed_release_payload(
            &existing.as_ref().expect("checked").json.0.to_value(),
            &plugin,
            &release,
        )
    } else {
        installed_payload(&plugin, &release)
    };
    match existing {
        Some(row) => {
            let id = row.id;
            super::catalog_write::write_kind(query, &row, &payload, Some(&name), Some(true))
                .await?;
            let updated: Option<InstalledKindRow> = query
                .fetch_optional(
                    CURRENT_RESULT_QUERY.replace("{cols}", KIND_COLUMNS),
                    (id, user_id),
                )
                .await?;
            let updated = updated.ok_or_else(|| coordination_error("plugin_write_conflict"))?;
            let json = updated.json.0.to_value();
            Ok(kind_to_item(&super::KindRow {
                id: updated.id,
                json,
            })
            .unwrap_or(Value::Null))
        }
        None => {
            let serialized = crate::json_compat::python_json_value(&payload);
            let execution = query
                .execute(
                    INSERT_INSTALLED_QUERY,
                    (user_id, name.as_str(), serialized.as_str()),
                )
                .await?;
            Ok(kind_to_item(&super::KindRow {
                id: execution.last_insert_id as i64,
                json: payload,
            })
            .unwrap_or(Value::Null))
        }
    }
}

/// `db.get(Plugin, id)`.
async fn plugin_row<Q: MysqlQuery>(
    query: &mut Q,
    plugin_id: i64,
) -> MysqlResult<Option<PluginRow>> {
    query
        .fetch_optional(
            PLUGIN_BY_ID_QUERY.replace("{cols}", PLUGIN_COLUMNS),
            (plugin_id,),
        )
        .await
}

/// `_find_installed_kind_by_name`.
async fn find_installed_by_name<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
    name: &str,
) -> MysqlResult<Option<InstalledKindRow>> {
    query
        .fetch_optional(
            INSTALLED_BY_NAME_QUERY.replace("{cols}", KIND_COLUMNS),
            (user_id, name),
        )
        .await
}

/// `_published_plugin`: reject a missing, unpublished or inaccessible plugin.
async fn published_plugin<Q, R>(
    query: &mut Q,
    resolvers: &crate::permissions::EntityResolvers<R>,
    user_id: i64,
    plugin: &PluginRow,
) -> MysqlResult<PluginRow>
where
    Q: MysqlQuery + crate::permissions::EntityQuery,
    R: brz_redis::Redis,
{
    if plugin.status != "published"
        || !matches!(
            plugin.visibility.as_str(),
            "personal" | "workspace" | "public"
        )
    {
        return Err(coordination_error("MARKETPLACE_PLUGIN_NOT_FOUND"));
    }
    if !plugin_can_access(query, None, resolvers, plugin, user_id).await? {
        return Err(coordination_error("MARKETPLACE_PLUGIN_NOT_FOUND"));
    }
    Ok(plugin.clone())
}

/// `_installable_release`.
async fn installable_release<Q: MysqlQuery>(
    query: &mut Q,
    plugin: &PluginRow,
    release_id: Option<i64>,
) -> MysqlResult<PluginReleaseRow> {
    let selected_id = release_id.unwrap_or(plugin.latest_release_id);
    if selected_id == 0 {
        return Err(coordination_error("INSTALLABLE_RELEASE_NOT_FOUND"));
    }
    let release: Option<PluginReleaseRow> = query
        .fetch_optional(
            RELEASE_BY_ID_QUERY.replace("{cols}", RELEASE_COLUMNS),
            (selected_id,),
        )
        .await?;
    match release {
        Some(release)
            if release.plugin_id == plugin.id
                && release.status == "ready"
                && release.scan_status == "passed" =>
        {
            Ok(release)
        }
        _ => Err(coordination_error("INSTALLABLE_RELEASE_NOT_FOUND")),
    }
}

/// `_installed_release_payload`: keep the user's runtime preferences.
fn installed_release_payload(
    current: &Value,
    plugin: &PluginRow,
    release: &PluginReleaseRow,
) -> Value {
    let spec = current.get("spec");
    let enabled = spec
        .and_then(|spec| spec.get("enabled"))
        .map(crate::json_compat::python_truthy)
        .unwrap_or(true);
    let component_states = spec
        .and_then(|spec| spec.get("componentStates"))
        .filter(|value| crate::json_compat::python_truthy(value))
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));
    let update_policy = spec
        .and_then(|spec| spec.get("updatePolicy"))
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "manual" | "auto"))
        .unwrap_or("auto")
        .to_string();
    let mut payload = installed_payload(plugin, release);
    if let Some(spec) = payload.get_mut("spec").and_then(Value::as_object_mut) {
        spec.insert("enabled".to_string(), Value::Bool(enabled));
        spec.insert("componentStates".to_string(), component_states);
        spec.insert("updatePolicy".to_string(), Value::String(update_policy));
    }
    payload
}

/// `_installed_payload`.
fn installed_payload(plugin: &PluginRow, release: &PluginReleaseRow) -> Value {
    let components = super::auto_update::components_with_manifest_account_auth(
        &release.scan_report_json.0.to_value(),
        &release.manifest_json.0.to_value(),
    );
    json!({
        "apiVersion": "agent.wecode.io/v1",
        "kind": "InstalledPlugin",
        "metadata": {
            "name": super::auto_update::kind_name(&plugin.catalog_namespace, &plugin.slug),
            "namespace": "default",
        },
        "spec": {
            "revision": 1,
            "source": {
                "type": MARKETPLACE,
                "providerKey": "wegent-market",
                "pluginKey": plugin.name,
                "catalogItemId": plugin.id.to_string(),
                "marketplace": super::auto_update::marketplace_name_for_visibility(&plugin.visibility),
            },
            "origin": "market",
            "pluginId": plugin.id,
            "releaseId": release.id,
            "desiredVersion": release.version,
            "updatePolicy": "auto",
            "sourceProvider": super::auto_update::source_provider(plugin),
            "sourceLabel": super::auto_update::source_label(plugin),
            "visibility": plugin.visibility,
            "displayName": plugin.display_name,
            "description": if plugin.summary.is_empty() { plugin.description_md.clone() } else { plugin.summary.clone() },
            "version": release.version,
            "installState": "installed",
            "enabled": true,
            "componentStates": super::auto_update::component_states(&components),
            "manifest": release.manifest_json.0.to_value(),
            "components": components,
            "interface": release.interface_json.0.to_value(),
            "packageRef": {
                "storageKey": release.storage_key,
                "checksum": format!("sha256:{}", release.sha256),
                "sizeBytes": release.size_bytes,
            },
            "sourcePayload": {"releaseId": release.id},
        },
        "status": {"state": "PendingSync"},
    })
}

/// The legacy branch: `install(commit=True)` then `enrich_installed_list`.
///
/// The recorded assignment only exercises the local branch; this branch keeps
/// the source contract for callers that install to their account without the
/// local intent protocol.
async fn legacy_install(
    state: &PluginState,
    user: &auth::InstalledPluginsUser,
    marketplace_id: i64,
    params: &InstallParams,
) -> Result<HttpResponse<Value>, FastApiError> {
    let user_id = user.id;
    let mysql = state.mysql.clone();
    let redis = state.redis.clone();
    let resolvers = state.entity_resolvers.clone();
    let release_id = params.release_id;
    let restore_deleted = params.restore_deleted;
    let plugin = mysql
        .with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |tx| {
                let mut query = &mut *tx;
                super::catalog_reconcile::reconcile_installed_catalog_refs(
                    &mut query,
                    redis.as_ref(),
                    &resolvers,
                    user_id,
                    None,
                )
                .await?;
                install_on(
                    &mut query,
                    &resolvers,
                    user_id,
                    marketplace_id,
                    release_id,
                    restore_deleted,
                )
                .await
            },
        )
        .await
        .map_err(map_install_error)?;
    // `enrich_installed_list` adds device status; the recorded local response
    // has `sync: null`, and the account branch returns the enriched item.
    let mut items = vec![plugin];
    super::enrich_installed_list(&state.mysql, &mut items, params.device_id.as_deref())
        .await
        .map_err(map_install_error)?;
    let enriched = items.pop().unwrap_or(Value::Null);
    Ok(HttpResponse::new(
        json!({"plugin": enriched, "sync": Value::Null}),
    ))
}

/// `hashlib.sha256(json.dumps({action,target,payload,intentOrder}, sort_keys=True,
/// separators=(",", ":")).encode()).hexdigest()`.
///
/// `sort_keys` orders the top-level keys `action < intentOrder < payload <
/// target` and the payload keys `releaseId < restoreDeleted`.
fn request_hash(
    action: &str,
    target: i64,
    release_id: Option<i64>,
    restore_deleted: bool,
    intent_order: i64,
) -> String {
    let release = match release_id {
        Some(id) => id.to_string(),
        None => "null".to_string(),
    };
    let payload = if restore_deleted {
        format!("{{\"releaseId\":{release},\"restoreDeleted\":true}}")
    } else {
        format!("{{\"releaseId\":{release}}}")
    };
    let encoded = format!(
        "{{\"action\":\"{action}\",\"intentOrder\":{intent_order},\"payload\":{payload},\"target\":{target}}}"
    );
    format!("{:x}", Sha256::digest(encoded.as_bytes()))
}

/// The source's `PluginWriteError`-derived codes keep their 503 mapping; the
/// opt-in protocol's own rejections are 409.
fn map_local_error(error: MysqlError) -> FastApiError {
    if let MysqlError::InvalidQuery { reason } = &error
        && matches!(
            reason.as_str(),
            "INTENT_SUPERSEDED" | "IDEMPOTENCY_CONFLICT" | "plugin_write_conflict"
        )
    {
        return FastApiError::detail(StatusCode::CONFLICT, reason);
    }
    http_error(error)
}

/// The legacy branch's rejections are the source's `HTTPException` statuses.
fn map_install_error(error: MysqlError) -> FastApiError {
    if let MysqlError::InvalidQuery { reason } = &error {
        let status = match reason.as_str() {
            "MARKETPLACE_PLUGIN_NOT_FOUND" | "INSTALLABLE_RELEASE_NOT_FOUND" => {
                Some(StatusCode::NOT_FOUND)
            }
            _ => None,
        };
        if let Some(status) = status {
            return FastApiError::detail(status, reason);
        }
    }
    if super::write_coordination::is_plugin_write_error(&error) {
        return http_error(error);
    }
    tracing::error!(
        db_errno = error.database_code(),
        "marketplace install failed"
    );
    FastApiError::unhandled()
}

#[cfg(test)]
#[path = "marketplace_install_tests.rs"]
mod tests;
