// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Versioned (`protocolVersion = 2`) plugin snapshot negotiation and fencing.
//!
//! Source: `app/services/device/plugin_sync_protocol.py` and
//! `app/services/device/plugin_change_sync.py::validate_ack`.
//!
//! A device that advertises the versioned protocol receives a
//! `plugin_sync` metadata block on every capability snapshot. The account's
//! `PluginSyncState` Kind carries the monotonic generation: a snapshot's
//! desired state is read and committed together with generation + 1, and every
//! dispatch first advances the per-device watermark so older acknowledgements
//! cannot materialize newer state.

use brz_mysql::{Mysql, MysqlIsolationLevel, MysqlResult, MysqlTransactionOptions};
use serde_json::{Map, Value};

use crate::PluginState;
use crate::device_identity::plugin_device_id_on;
use crate::json_compat::{python_json_value, python_str};
use crate::plugins_marketplace::db::{InstalledKindRow, KIND_COLUMNS};
use brz_mysql::MysqlExecutor;

use super::desired_capabilities::{BuildError, build_desired_capabilities_for_registration_on};
use super::write_coordination::{PluginWriteLease, coordination_error};

/// `PLUGIN_SYNC_VERSION`.
pub(crate) const PLUGIN_SYNC_VERSION: i64 = 2;
/// `PLUGIN_SYNC_STATE_KIND`.
const PLUGIN_SYNC_STATE_KIND: &str = "PluginSyncState";
/// `PLUGIN_SYNC_STATE_NAMESPACE`.
const PLUGIN_SYNC_STATE_NAMESPACE: &str = "plugin-sync";
/// `PLUGIN_SYNC_STATE_NAME`.
const PLUGIN_SYNC_STATE_NAME: &str = "account";

mod merge_flush;
pub(super) mod periodic;
mod retry;
pub(super) use merge_flush::flush_acknowledgement;
use merge_flush::flush_merged_sync_state;
use retry::wait_on_metadata_conflict;
pub(super) use retry::{
    WRITE_BUDGET, plugin_receipt_retry_delay, retry_account_write, retry_plugin_receipt,
    retry_reconciliation_receipt, retry_sync_write, with_sync_write_budget,
};

/// `_sync_state`'s optimistic read over one active account state row.
fn sync_state_statement(user_id: i64) -> String {
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {user_id} AND kinds.kind = \
         'PluginSyncState' AND kinds.namespace = 'plugin-sync' AND kinds.name = 'account' \
         AND kinds.is_active IS true"
    )
}

/// `db.add(Kind(...))` for a missing account state row.
const INSERT_SYNC_STATE_QUERY: &str = "INSERT INTO kinds (user_id, kind, name, namespace, json, \
     is_active, created_at, updated_at) VALUES (?, 'PluginSyncState', 'account', 'plugin-sync', ?, \
     true, now(), now())";

/// `flush_sync_revision`'s strict branch: the full-document CAS that SQLAlchemy
/// renders for `Kind.json["spec"]["revision"].as_integer()`. The client sends
/// the rendered document and predicate values as text (`COM_QUERY`).
fn update_sync_state_statement(
    serialized: &str,
    state_id: i64,
    user_id: i64,
    revision: i64,
) -> String {
    format!(
        "UPDATE kinds SET json={}, updated_at=now() WHERE kinds.id = {} AND kinds.user_id = {} AND kinds.kind = 'PluginSyncState' AND kinds.namespace = 'plugin-sync' AND kinds.name = 'account' AND coalesce(CASE JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"revision\"') WHEN 'null' THEN NULL ELSE CAST(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"revision\"') AS SIGNED INTEGER) END, 0) = {}",
        crate::plugins_installed::sql_text::quote(serialized),
        state_id,
        user_id,
        revision
    )
}

/// `supports_plugin_sync_v2`: only an explicit integer `protocolVersion = 2`
/// advertisement selects the versioned payload.
pub(crate) fn supports_plugin_sync_v2(runtime_features: Option<&Value>) -> bool {
    let Some(features) = runtime_features.and_then(Value::as_object) else {
        return false;
    };
    let Some(advertisement) = features.get("pluginSync").and_then(Value::as_object) else {
        return false;
    };
    // `type(version) is int and version == 2`: floats, booleans and strings do
    // not advertise the protocol.
    advertisement.get("protocolVersion").and_then(Value::as_i64) == Some(PLUGIN_SYNC_VERSION)
}

/// One account `PluginSyncState` row (`_sync_state`).
pub struct PluginSyncState {
    /// The row id; absent when the account has no state row yet.
    pub id: Option<i64>,
    /// The stored Kind document.
    pub json: Value,
}

pub(crate) async fn ensure_sync_state<M: Mysql, R: brz_redis::Redis>(
    mysql: &M,
    redis: Option<&R>,
    user_id: i64,
) -> MysqlResult<()> {
    if sync_state_exists(mysql, user_id).await? {
        return Ok(());
    }
    let lease = PluginWriteLease::acquire_names(redis, user_id, vec!["@sync-init".into()]).await?;
    initialize_sync_state(mysql, user_id, lease, None).await
}

pub(super) async fn sync_state_exists<M: Mysql>(mysql: &M, user_id: i64) -> MysqlResult<bool> {
    mysql
        .with_transaction(async |tx| {
            let mut query = &mut *tx;
            Ok(lock_plugin_sync_state(&mut query, user_id)
                .await?
                .id
                .is_some())
        })
        .await
}

pub(super) async fn initialize_sync_state<M: Mysql, R: brz_redis::Redis>(
    mysql: &M,
    user_id: i64,
    lease: PluginWriteLease<'_, R>,
    deadline: Option<tokio::time::Instant>,
) -> MysqlResult<()> {
    let transaction = mysql.with_transaction(async |tx| {
        let mut query = &mut *tx;
        let state = lock_plugin_sync_state(&mut query, user_id).await?;
        if state.id.is_none() {
            lease.verify_owned().await?;
            write_sync_state(&mut query, user_id, &state, &state.json).await?;
        }
        Ok(())
    });
    // A timed-out COMMIT is ambiguous. Keep the fence until expiry in that
    // case, but never cancel cleanup of a confirmed outcome at the deadline.
    let result = match deadline {
        Some(end) => tokio::time::timeout_at(end, transaction)
            .await
            .map_err(|_| coordination_error("plugin_write_busy"))?,
        None => transaction.await,
    };
    if matches!(
        &result,
        Ok(_) | Err(brz_mysql::MysqlError::InvalidQuery { .. })
    ) {
        lease.release().await;
    }
    result
}

impl PluginSyncState {
    /// A replacement account row may have the same revision as its predecessor.
    pub(super) fn version(&self) -> MysqlResult<(Option<i64>, i64)> {
        Ok((
            self.id,
            super::write_coordination::business_revision(&self.json)?,
        ))
    }

    /// `_sync_state`'s default document, used when the row is created.
    pub(super) fn default_document() -> Value {
        let mut metadata = Map::new();
        metadata.insert(
            "name".to_string(),
            Value::String(PLUGIN_SYNC_STATE_NAME.to_string()),
        );
        metadata.insert(
            "namespace".to_string(),
            Value::String(PLUGIN_SYNC_STATE_NAMESPACE.to_string()),
        );
        let mut spec = Map::new();
        spec.insert("generation".to_string(), Value::from(0));
        let mut document = Map::new();
        document.insert(
            "apiVersion".to_string(),
            Value::String("agent.wecode.io/v1".to_string()),
        );
        document.insert(
            "kind".to_string(),
            Value::String(PLUGIN_SYNC_STATE_KIND.to_string()),
        );
        document.insert("metadata".to_string(), Value::Object(metadata));
        document.insert("spec".to_string(), Value::Object(spec));
        Value::Object(document)
    }
}

/// `lock_plugin_sync_state`'s state read.
///
/// Callers compare the metadata revision when publishing their snapshot or
/// watermark. No account-wide plugin lease is held while loading desired state.
/// Duplicate state rows abort the caller's transaction.
pub async fn lock_plugin_sync_state<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
) -> MysqlResult<PluginSyncState> {
    let rows: Vec<InstalledKindRow> = query.fetch_all(sync_state_statement(user_id), ()).await?;
    let mut rows = rows;
    match rows.len() {
        0 => Ok(PluginSyncState {
            id: None,
            json: PluginSyncState::default_document(),
        }),
        1 => {
            let row = rows.swap_remove(0);
            Ok(PluginSyncState {
                id: Some(row.id),
                json: row.json.0.to_value(),
            })
        }
        _ => Err(coordination_error("plugin_write_conflict")),
    }
}

/// `_next_generation`: `spec.generation` plus one, over a non-negative integer.
pub(crate) fn next_generation(document: &Value) -> i64 {
    let current = document
        .get("spec")
        .and_then(Value::as_object)
        .and_then(|spec| spec.get("generation"));
    generation_value(current) + 1
}

/// Python `_generation`: only a non-negative integer counts.
fn generation_value(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number.as_i64().filter(|value| *value >= 0).unwrap_or(0),
        _ => 0,
    }
}

/// `plugin_snapshot_watermark`: the highest generation already applied to one
/// device, either through a complete snapshot or one plugin entry.
pub fn plugin_snapshot_watermark(document: &Value, device_id: &str, installed_id: i64) -> i64 {
    let Some(device) = device_entry(document, device_id) else {
        return 0;
    };
    let complete = generation_value(device.get("complete_generation"));
    let plugin = device
        .get("plugins")
        .and_then(Value::as_object)
        .and_then(|plugins| plugins.get(&installed_id.to_string()));
    complete.max(generation_value(plugin))
}

/// Merge an issued receipt against the live row at the flush boundary.
/// Unrelated plugins can advance the account revision without invalidating
/// this receipt. A newer dispatch for this target still requires revalidation.
pub async fn merge_local_receipt_watermark<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    state: &PluginSyncState,
    device_id: &str,
    installed_id: i64,
    generation: i64,
) -> MysqlResult<()> {
    let id = state
        .id
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    let row: InstalledKindRow = query
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE id=? AND user_id=?
                 AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'
                 AND is_active=1 FOR UPDATE"
            ),
            (id, user_id),
        )
        .await?
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    let current = PluginSyncState {
        id: Some(row.id),
        json: row.json.0.to_value(),
    };
    if generation > generation_value(current.json["spec"].get("generation"))
        || plugin_snapshot_watermark(&current.json, device_id, installed_id)
            != plugin_snapshot_watermark(&state.json, device_id, installed_id)
    {
        tracing::debug!(
            user_id,
            installed_id,
            "Local plugin receipt watermark changed"
        );
        return Err(coordination_error("plugin_write_conflict"));
    }
    let mut document = current.json.clone();
    advance_plugin_snapshot_watermark(&mut document, device_id, generation, false, &[installed_id]);
    write_sync_state_document(
        query,
        current.id,
        user_id,
        &python_json_value(&document),
        true,
    )
    .await
}

/// One device's state entry, if the document carries one.
fn device_entry<'a>(document: &'a Value, device_id: &str) -> Option<&'a Map<String, Value>> {
    document
        .get("spec")?
        .as_object()?
        .get("devices")?
        .as_object()?
        .get(device_id)?
        .as_object()
}

/// `advance_plugin_snapshot_watermark`.
pub fn advance_plugin_snapshot_watermark(
    document: &mut Value,
    device_id: &str,
    generation: i64,
    complete: bool,
    installed_plugin_ids: &[i64],
) {
    let generation = generation.max(0);
    let Value::Object(root) = document else {
        return;
    };
    let spec = root
        .entry("spec".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let Value::Object(spec) = spec else {
        return;
    };
    let current = generation_value(spec.get("generation"));
    spec.insert(
        "generation".to_string(),
        Value::from(current.max(generation)),
    );
    let devices = spec
        .entry("devices".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let Value::Object(devices) = devices else {
        return;
    };
    let device = devices
        .entry(device_id.to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let Value::Object(device) = device else {
        return;
    };
    if device.contains_key("periodic") {
        let latest = generation_value(device.get("latestIntentGeneration"));
        device.insert(
            "latestIntentGeneration".to_string(),
            Value::from(latest.max(generation)),
        );
    }
    if complete {
        let current = generation_value(device.get("complete_generation"));
        device.insert(
            "complete_generation".to_string(),
            Value::from(current.max(generation)),
        );
    }
    let plugins = device
        .entry("plugins".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let Value::Object(plugins) = plugins else {
        return;
    };
    for installed_id in installed_plugin_ids {
        let key = installed_id.to_string();
        let current = generation_value(plugins.get(&key));
        plugins.insert(key, Value::from(current.max(generation)));
    }
}

/// Store one state document: update the existing row, or insert the missing
/// one. SQLAlchemy flushes nothing when the document did not change.
pub(crate) async fn write_sync_state<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    state: &PluginSyncState,
    document: &Value,
) -> MysqlResult<()> {
    let changed = document != &state.json;
    write_sync_state_document(
        query,
        state.id,
        user_id,
        &python_json_value(document),
        changed,
    )
    .await
}

/// Emit one state document write at a flush boundary.
///
/// Request a CAS when metadata changes or dependent device writes need a
/// commit fence. An unchanged document with no dependent writes needs no UPDATE.
pub(crate) async fn write_sync_state_document<Q: MysqlExecutor>(
    query: &mut Q,
    state_id: Option<i64>,
    user_id: i64,
    document: &str,
    requires_cas: bool,
) -> MysqlResult<()> {
    let mut payload: Value =
        serde_json::from_str(document).map_err(|_| coordination_error("plugin_write_conflict"))?;
    let revision = super::write_coordination::business_revision(&payload)?;
    payload["spec"]["revision"] = Value::from(revision + 1);
    let serialized = python_json_value(&payload);
    match state_id {
        Some(id) => {
            if !requires_cas {
                return Ok(());
            }
            let statement = update_sync_state_statement(&serialized, id, user_id, revision);
            let updated = query.execute(statement, ()).await?;
            if updated.rows_affected != 1 {
                return Err(coordination_error("plugin_write_conflict"));
            }
        }
        None => {
            query
                .execute(INSERT_SYNC_STATE_QUERY, (user_id, serialized))
                .await?;
        }
    }
    Ok(())
}

pub(crate) async fn touch_desired_state<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
) -> MysqlResult<()> {
    let advance = super::periodic_policy::ADVANCE_DESIRED;
    let updated = query.execute(
        format!("UPDATE kinds SET json=JSON_SET(json,{advance},'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1),updated_at=NOW() WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=1"), (user_id,),
    ).await?;
    if updated.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

/// One desired-state snapshot built inside a versioned transaction.
pub(crate) struct VersionedSnapshot {
    pub payload: Value,
    pub generation: i64,
}

pub(crate) struct BoundPluginSnapshot {
    pub payload: Value,
    pub binding: crate::device_identity::DeviceBinding,
}

/// The desired-state shape a versioned snapshot carries.
#[derive(Debug, Clone, Copy)]
pub(crate) enum VersionedSnapshotKind<'a> {
    /// Registration follow-up: full capabilities; `include_plugins=false`
    /// defers plugins and falls back to `mode="merge"`.
    Registration { include_plugins: bool },
    /// Plugin reconciliation: the plugins-only merge payload.
    Plugins,
    Delta {
        id: i64,
        dispatch: Option<&'a super::desired_capabilities::DispatchClock>,
    },
}

/// `load_versioned_plugin_payload`'s in-transaction body.
///
/// The account state read, the desired-state build and the generation write
/// share one transaction: a higher generation can then never describe older
/// state, and the `InstalledSkill` read happens after `PluginSyncState`. The
/// guard runs the source's `before_flush` lease check before the write.
pub(crate) async fn build_versioned_snapshot<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    kind: VersionedSnapshotKind<'_>,
    guard: Option<&dyn wegent_plugin_store::LeaseCheck>,
    binding: Option<&crate::device_identity::DeviceBinding>,
) -> Result<VersionedSnapshot, BuildError> {
    if matches!(kind, VersionedSnapshotKind::Plugins) {
        let binding = binding.ok_or_else(|| coordination_error("device_binding_required"))?;
        if !binding.validate_on(query, user_id).await? {
            return Err(coordination_error("device_binding_changed").into());
        }
    }
    let snapshot_state = lock_plugin_sync_state(query, user_id).await?;
    let generation = next_generation(&snapshot_state.json);
    let mut document = snapshot_state.json.clone();
    if let (VersionedSnapshotKind::Plugins, Some(binding)) = (kind, binding) {
        periodic::prepare(query, user_id, binding, generation, &mut document).await;
    }
    let payload = match kind {
        VersionedSnapshotKind::Registration { include_plugins } => {
            build_desired_capabilities_for_registration_on(
                query,
                user_id,
                device_id,
                include_plugins,
                binding,
            )
            .await?
        }
        VersionedSnapshotKind::Delta { id, dispatch } => {
            super::desired_capabilities::build_delta(
                query, user_id, device_id, id, binding, dispatch,
            )
            .await?
        }
        VersionedSnapshotKind::Plugins => {
            super::desired_capabilities::build_desired_plugins_on(
                query, user_id, device_id, binding,
            )
            .await?
        }
    };
    let mut payload = payload;
    if matches!(kind, VersionedSnapshotKind::Plugins) {
        payload["desired_revision"] = Value::from(periodic::desired_revision(&document));
    }
    set_generation(&mut document, generation);
    if let Some(guard) = guard {
        guard.check().await?;
    }
    write_sync_state(query, user_id, &snapshot_state, &document).await?;
    Ok(VersionedSnapshot {
        payload,
        generation,
    })
}

/// `load_versioned_plugin_payload` for the registration follow-up.
pub(crate) async fn load_versioned_registration_payload(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    include_plugins: bool,
    complete: bool,
    binding: Option<&crate::device_identity::DeviceBinding>,
) -> Result<Value, BuildError> {
    load_versioned_payload(
        state,
        user_id,
        device_id,
        VersionedSnapshotKind::Registration { include_plugins },
        complete,
        binding,
    )
    .await
}

/// `load_versioned_plugin_payload` for the plugin-only reconcile snapshot.
pub(crate) async fn load_versioned_plugins_payload(
    state: &PluginState,
    user_id: i64,
    binding: &crate::device_identity::DeviceBinding,
) -> Result<BoundPluginSnapshot, BuildError> {
    let payload = load_versioned_payload(
        state,
        user_id,
        binding.canonical_id(),
        VersionedSnapshotKind::Plugins,
        true,
        Some(binding),
    )
    .await?;
    Ok(BoundPluginSnapshot {
        payload,
        binding: binding.clone(),
    })
}

/// `load_versioned_plugin_payload`: commit the snapshot's sequence before
/// dispatch in a fresh transaction that also advances
/// `PluginSyncState.spec.generation`. The payload carries the `plugin_sync`
/// block the source returns.
pub(super) async fn load_versioned_payload(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    kind: VersionedSnapshotKind<'_>,
    complete: bool,
    binding: Option<&crate::device_identity::DeviceBinding>,
) -> Result<Value, BuildError> {
    with_sync_write_budget(async {
        let mut backoff = 10;
        loop {
            let mut build_error = None;
            let mut generation = 0;
            let outcome = state
                .mysql
                .with_transaction_options(
                    MysqlTransactionOptions::default()
                        .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                    async |tx| {
                        let mut query = &mut *tx;
                        let snapshot = build_versioned_snapshot(
                            &mut query, user_id, device_id, kind, None, binding,
                        )
                        .await
                        .map_err(|error| match error {
                            BuildError::Mysql(error) => error,
                            error => {
                                build_error = Some(error);
                                coordination_error("plugin_snapshot_build_failed")
                            }
                        })?;
                        generation = snapshot.generation;
                        Ok(snapshot.payload)
                    },
                )
                .await;
            if wait_on_metadata_conflict(device_id, outcome.as_ref().err(), &mut backoff).await {
                continue;
            }
            if let Some(error) = build_error {
                return Err(error);
            }
            let mut payload = outcome.map_err(BuildError::Mysql)?;
            payload["plugin_sync"] = plugin_sync_metadata(generation, complete);
            return Ok(payload);
        }
    })
    .await
}

/// `document.setdefault("spec", {})["generation"] = generation`.
fn set_generation(document: &mut Value, generation: i64) {
    let Value::Object(root) = document else {
        return;
    };
    let spec = root
        .entry("spec".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if let Value::Object(spec) = spec {
        spec.insert("generation".to_string(), Value::from(generation));
    }
}

/// `PluginSyncMetadata` for one snapshot.
fn plugin_sync_metadata(generation: i64, complete: bool) -> Value {
    let mut metadata = Map::new();
    metadata.insert("version".to_string(), Value::from(PLUGIN_SYNC_VERSION));
    metadata.insert("generation".to_string(), Value::from(generation));
    metadata.insert("complete".to_string(), Value::Bool(complete));
    Value::Object(metadata)
}

/// `register_plugin_snapshot_intent`: fence older acknowledgements before the
/// snapshot leaves for the device.
pub async fn register_plugin_snapshot_intent(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    payload: &Value,
    binding: Option<&crate::device_identity::DeviceBinding>,
) -> MysqlResult<()> {
    with_sync_write_budget(async {
        let Some(metadata) = payload.get("plugin_sync") else {
            return Ok(());
        };
        let generation = generation_value(metadata.get("generation"));
        let complete = metadata.get("complete") == Some(&Value::Bool(true));
        let installed_plugin_ids = payload_plugin_ids(payload);
        let mut backoff = 10;
        loop {
            let outcome = state
                .mysql
                .with_transaction_options(
                    MysqlTransactionOptions::default()
                        .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                    async |tx| {
                        let mut query = &mut *tx;
                        let mut snapshot_state =
                            lock_plugin_sync_state(&mut query, user_id).await?;
                        let canonical_device_id = match binding {
                            Some(binding) => {
                                let valid = if payload["scope"] == "plugin_delta" {
                                    super::marketplace_broadcast::routes::persisted(
                                        &mut query,
                                        user_id,
                                        binding.canonical_id(),
                                    )
                                    .await?
                                    .as_ref()
                                    .and_then(|r| {
                                        crate::device_identity::DeviceBinding::from_owned_record(
                                            user_id, r,
                                        )
                                    })
                                    .as_ref()
                                        == Some(binding)
                                } else {
                                    binding.validate_on(&mut query, user_id).await?
                                };
                                if !valid {
                                    return Err(coordination_error("device_binding_changed"));
                                }
                                binding.canonical_id().to_owned()
                            }
                            None => plugin_device_id_on(&mut query, user_id, device_id).await?,
                        };
                        let mut document = snapshot_state.json.clone();
                        advance_plugin_snapshot_watermark(
                            &mut document,
                            &canonical_device_id,
                            generation,
                            complete,
                            &installed_plugin_ids,
                        );
                        // The source assigns the advanced document back to the
                        // ORM row even when no watermark moved, so the flush
                        // still increments the revision with an empty patch.
                        flush_merged_sync_state(&mut query, user_id, &mut snapshot_state, &document)
                            .await
                    },
                )
                .await;
            if wait_on_metadata_conflict(device_id, outcome.as_ref().err(), &mut backoff).await {
                continue;
            }
            return outcome;
        }
    })
    .await
}

/// The `installed_plugin_id` values of both payload plugin fields.
pub(super) fn payload_plugin_ids(payload: &Value) -> Vec<i64> {
    let mut ids = Vec::new();
    for field in ["plugins", "removed_plugins"] {
        let Some(items) = payload.get(field).and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            if let Some(id) = item.get("installed_plugin_id").and_then(Value::as_i64) {
                ids.push(id);
            }
        }
    }
    ids
}

pub(super) fn versioned_rejection(response: &Value) -> Option<&str> {
    if response["success"] == false
        && ["plugin_sync", "scope", "plugins"]
            .iter()
            .all(|field| response.get(*field).is_none())
        && let Some(error) = response["error"]
            .as_str()
            .filter(|error| !error.trim().is_empty())
    {
        return Some(error);
    }
    None
}

/// `validate_ack`: only an explicit, generation-matching acknowledgement can
/// materialize a versioned snapshot. Returns the source's error text.
pub(crate) fn validate_plugin_ack<'a>(payload: &Value, response: &'a Value) -> Option<&'a str> {
    let metadata = payload.get("plugin_sync")?;
    if !response.get("success").is_some_and(Value::is_boolean) {
        return Some("Device returned invalid plugin acknowledgement success");
    }
    if let Some(error) = versioned_rejection(response) {
        return Some(error);
    }
    let Some(acknowledgement) = response.get("plugin_sync").and_then(Value::as_object) else {
        return Some("Device returned a mismatched plugin snapshot acknowledgement");
    };
    if !acknowledgement.get("version").is_some_and(is_integer)
        || !acknowledgement.get("generation").is_some_and(is_integer)
        || !acknowledgement
            .get("complete")
            .is_some_and(Value::is_boolean)
        || response.get("plugin_sync") != Some(metadata)
    {
        return Some("Device returned a mismatched plugin snapshot acknowledgement");
    }
    let expected_scope = payload
        .get("scope")
        .filter(|value| crate::json_compat::python_truthy(value))
        .cloned()
        .unwrap_or_else(|| Value::String("all".to_string()));
    if response.get("scope") != Some(&expected_scope) {
        return Some("Device returned a mismatched plugin snapshot acknowledgement");
    }
    let Some(items) = response.get("plugins").and_then(Value::as_array) else {
        return Some("Device returned invalid plugin acknowledgement items");
    };
    if items.iter().any(|item| !item.is_object()) {
        return Some("Device returned invalid plugin acknowledgement items");
    }
    let Some(generation) = metadata.get("generation").and_then(Value::as_i64) else {
        return Some("Device returned a mismatched plugin snapshot acknowledgement");
    };
    let complete = metadata.get("complete") == Some(&Value::Bool(true));
    let mut expected: Vec<(String, (&'static str, &Value))> = Vec::new();
    for (field, operation) in [("plugins", "upsert"), ("removed_plugins", "remove")] {
        let Some(items) = payload.get(field).and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let Some(id) = item.get("installed_plugin_id") else {
                return Some("Device returned unexpected plugin acknowledgement items");
            };
            expected.push((python_str(id), (operation, item)));
        }
    }
    let mut seen: Vec<String> = Vec::new();
    for item in items {
        let identity = python_str(item.get("id").unwrap_or(&Value::Null));
        let inferred_removal = complete
            && !expected.iter().any(|(key, _)| key == &identity)
            && item.get("operation").and_then(Value::as_str) == Some("remove")
            && matches!(
                item.get("status").and_then(Value::as_str),
                Some("removed" | "failed" | "superseded")
            );
        if (!expected.iter().any(|(key, _)| key == &identity) && !inferred_removal)
            || seen.contains(&identity)
        {
            return Some("Device returned unexpected plugin acknowledgement items");
        }
        seen.push(identity.clone());
        let item_generation = item.get("generation");
        if !item_generation.is_some_and(is_integer)
            || item_generation.and_then(Value::as_i64) != Some(generation)
        {
            return Some("Device returned an obsolete plugin acknowledgement");
        }
        if inferred_removal {
            continue;
        }
        let (operation, expected_spec) = expected
            .iter()
            .find(|(key, _)| key == &identity)
            .map(|(_, value)| *value)
            .expect("the identity was found above");
        let status = item.get("status").and_then(Value::as_str);
        if !matches!(
            status,
            Some("synced" | "source_preserved" | "removed" | "failed" | "superseded")
        ) {
            return Some("Device returned an invalid plugin acknowledgement status");
        }
        if item.get("operation").and_then(Value::as_str) != Some(operation) {
            return Some("Device returned a mismatched plugin operation");
        }
        if status == Some("source_preserved")
            && (expected_spec.get("personal_source_owner") != Some(&Value::Bool(true))
                || !super::personal_source::valid_source(&item["source"]))
        {
            return Some("Device returned an invalid personal source acknowledgement");
        }
        if matches!(status, Some("synced" | "source_preserved"))
            && (operation != "upsert"
                || item.get("version") != expected_spec.get("version")
                || item.get("checksum") != expected_spec.get("checksum"))
        {
            return Some("Device returned a mismatched plugin package acknowledgement");
        }
        if status == Some("removed") && operation != "remove" {
            return Some("Device returned a mismatched plugin removal acknowledgement");
        }
    }
    if !expected.iter().all(|(key, _)| seen.contains(key)) {
        return Some("Device did not acknowledge every requested plugin");
    }
    None
}

/// Python `type(value) is int`.
fn is_integer(value: &Value) -> bool {
    matches!(value, Value::Number(number) if number.is_i64() || number.is_u64())
}

#[cfg(test)]
mod tests;
