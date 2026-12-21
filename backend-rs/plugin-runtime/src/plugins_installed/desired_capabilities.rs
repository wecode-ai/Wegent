// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `device_capability_sync_service.build_desired_capabilities`.
//!
//! Source: `app/services/device/capability_sync_service.py` (`build_desired_
//! capabilities` at line 98 and the `_load_*`, `_resolve_*`, `_device_release_
//! overrides`, `_plugin_payload`, `_skill_payload`, and `_mcp` helpers).
//!
//! Builds the full desired capability snapshot for one account and device in
//! the source's query order: installed skills, installed plugins (including the
//! device's preserved release overrides), then installed MCPs.

use std::collections::HashMap;

mod plugin_payload;

use brz_mysql::{MysqlError, MysqlResult};
use chrono::{Duration, Utc};
use serde_json::{Map, Value};

use crate::device_identity::{DeviceBinding, DeviceIdentitySnapshot};
use crate::plugins_marketplace::db::{
    DEVICE_COLUMNS, InstalledKindRow, KIND_COLUMNS, PluginReleaseRow, RELEASE_COLUMNS,
};
use brz_mysql::MysqlExecutor;
use wegent_plugin_store::{PluginDeviceInstallationRow, coalesce_plugin_device_rows_resolved};
use wegent_storage::s3_presign;

/// `PLUGIN_AUTO_UPDATE_FAILURE_LIMIT` (`app/core/constants.py`).
const AUTO_UPDATE_FAILURE_LIMIT: i64 = 3;
/// `settings.PLUGIN_PACKAGE_URL_EXPIRES_SECONDS`.
const PLUGIN_PACKAGE_URL_EXPIRES_SECONDS: u64 = 600;

/// A desired-state build failure: a MySQL read or the source's presign client.
#[derive(Debug)]
pub enum BuildError {
    /// A recorded database read failed.
    Mysql(MysqlError),
    /// `object_storage_presign_service` rejected its configuration or signing.
    Dependency(DependencyFailure),
}

impl From<MysqlError> for BuildError {
    fn from(error: MysqlError) -> Self {
        Self::Mysql(error)
    }
}

impl From<DependencyFailure> for BuildError {
    fn from(error: DependencyFailure) -> Self {
        Self::Dependency(error)
    }
}

impl std::fmt::Display for BuildError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Mysql(error) => write!(formatter, "{error}"),
            Self::Dependency(error) => write!(formatter, "{error}"),
        }
    }
}

impl std::error::Error for BuildError {}

/// Build `{"mode", "skills", "plugins", "mcps"}` for one account and device.
///
/// `mode` is validated like `_validate_mode`; this route always passes
/// `replace`.
pub(crate) async fn build_desired_capabilities_on<Q>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    mode: &str,
    binding: Option<&DeviceBinding>,
) -> Result<Value, BuildError>
where
    Q: MysqlExecutor,
{
    let skills = load_installed_skills(query, user_id).await?;
    let plugins = load_installed_plugins(query, user_id, device_id, binding).await?;
    let mcps = load_installed_mcps(query, user_id).await?;
    let mut payload = Map::new();
    payload.insert("mode".to_string(), Value::String(mode.to_string()));
    payload.insert("skills".to_string(), Value::Array(skills));
    payload.insert("plugins".to_string(), Value::Array(plugins));
    payload.insert("mcps".to_string(), Value::Array(mcps));
    Ok(Value::Object(payload))
}

/// Source `build_desired_capabilities` for the registration-time sync.
///
/// The registration path passes `include_plugins`: when plugin coordination
/// is unavailable the source loads no plugins and falls back to `mode="merge"`
/// so existing client plugins are preserved. Key order matches the source
/// dict (`mode`, `skills`, `mcps`, then `plugins`).
pub(crate) async fn build_desired_capabilities_for_registration_on<Q>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    include_plugins: bool,
    binding: Option<&DeviceBinding>,
) -> Result<Value, BuildError>
where
    Q: MysqlExecutor,
{
    let skills = load_installed_skills(query, user_id).await?;
    let plugins = if include_plugins {
        load_installed_plugins(query, user_id, device_id, binding).await?
    } else {
        Vec::new()
    };
    let mcps = load_installed_mcps(query, user_id).await?;
    let mut payload = Map::new();
    payload.insert(
        "mode".to_string(),
        Value::String(if include_plugins { "replace" } else { "merge" }.to_string()),
    );
    payload.insert("skills".to_string(), Value::Array(skills));
    payload.insert("mcps".to_string(), Value::Array(mcps));
    if include_plugins {
        payload.insert("plugins".to_string(), Value::Array(plugins));
    }
    Ok(Value::Object(payload))
}

/// Source `build_desired_plugins`: the plugins-only merge payload used by the
/// reconcile branch. It never loads skills or MCPs. The reconcile flow owns a
/// write transaction, so the builder always runs on the caller's session.
pub(crate) async fn build_desired_plugins_on<Q>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    binding: Option<&DeviceBinding>,
) -> Result<Value, BuildError>
where
    Q: MysqlExecutor,
{
    let plugins = load_installed_plugins(query, user_id, device_id, binding).await?;
    let mut payload = Map::new();
    payload.insert("mode".to_string(), Value::String("merge".to_string()));
    payload.insert("scope".to_string(), Value::String("plugins".to_string()));
    payload.insert("plugins".to_string(), Value::Array(plugins));
    Ok(Value::Object(payload))
}

/// Read the account's managed plugins on the caller's primary transaction.
/// Device overrides and object-store signing do not participate in local HTTP sync.
pub(super) async fn build_local_plugins<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
) -> Result<(Value, Value), BuildError> {
    let rows: Vec<InstalledKindRow> = query.fetch_all(format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE user_id = ? AND kind = 'InstalledPlugin' AND namespace = 'default' ORDER BY id ASC"
    ), (user_id,)).await?;

    let marked = rows
        .iter()
        .filter_map(super::builtin_cloud::marked_row)
        .collect();
    let hidden = super::builtin_cloud::hidden_installations(query, false, marked).await?;
    let mut prepared = Vec::new();
    let mut revisions = Map::new();
    for row in &rows {
        if hidden.contains(&row.id) {
            continue;
        }
        let json = row.json.0.to_value();
        if let Ok(revision) = super::write_coordination::business_revision(&json) {
            revisions.insert(row.id.to_string(), Value::from(revision));
        }
        if row.is_active && is_synced_install(&json) {
            prepared.push(plugin_payload::prepare(row, &json, None, true));
        }
    }
    let plugins = render_plugin_batch(query, user_id, prepared).await?;
    Ok((
        serde_json::json!({"mode":"merge", "scope":"plugins", "plugins":plugins}),
        Value::Object(revisions),
    ))
}

mod legacy;
pub(crate) use legacy::DispatchClock;
use legacy::{Issue, dispatch_time};
pub(super) use legacy::{PackageKeys, build_persisted};

async fn render_plugin_batch<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    prepared: Vec<plugin_payload::PreparedPluginPayload>,
) -> Result<Vec<Value>, BuildError> {
    let mut release_ids: Vec<_> = prepared
        .iter()
        .filter_map(|payload| payload.release_id())
        .collect();
    release_ids.sort_unstable();
    release_ids.dedup();
    let releases: HashMap<_, _> =
        crate::plugins_marketplace::db::list_release_rows_by_ids_on(query, &release_ids)
            .await?
            .into_iter()
            .map(|row| (row.id, row))
            .collect();
    let mut plugins = Vec::with_capacity(prepared.len());
    for payload in prepared {
        let release = payload.release_id().and_then(|id| releases.get(&id));
        plugins.push(payload.render(release)?);
    }
    super::personal_source::mark_owned_payloads(query, user_id, &mut plugins).await?;
    Ok(plugins)
}

/// Restrict a mutation to one owned installation; full reconciliation remains
/// responsible for discovering unrelated account changes and implicit removals.
pub(super) async fn restrict_local_plugin<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    installed_id: i64,
    payload: &mut Value,
) -> Result<Value, BuildError> {
    let Some(row) = query.fetch_optional::<_,_,InstalledKindRow>(format!("SELECT {KIND_COLUMNS} FROM kinds WHERE id = ? AND user_id = ? AND kind = 'InstalledPlugin' AND namespace = 'default'"), (installed_id,user_id)).await? else {
        return Err(brz_mysql::MysqlError::InvalidQuery{reason:"SNAPSHOT_NOT_OWNED".into()}.into());
    };
    let mut plugins = Vec::new();
    let document = row.json.0.to_value();
    let hidden = super::builtin_cloud::hidden_installations(
        query,
        false,
        super::builtin_cloud::marked_value(row.id, &document)
            .into_iter()
            .collect(),
    )
    .await?;
    if hidden.contains(&row.id) {
        payload["scope"] = Value::String("plugin_delta".into());
        payload["plugins"] = Value::Array(Vec::new());
        payload["removed_plugins"] = Value::Array(Vec::new());
        return Ok(serde_json::json!({}));
    }
    if row.is_active && is_synced_install(&document) && !hidden.contains(&row.id) {
        plugins.push(plugin_payload(query, &row, None, true, None).await?);
    }
    let mut removed = Vec::new();
    if plugins.is_empty() {
        let document = row.json.0.to_value();
        let spec = object_or_empty(document.get("spec"));
        let source = object_or_empty(spec.get("source"));
        removed.push(serde_json::json!({"installed_plugin_id":installed_id,"name":plugin_payload_name(&row,&document,&spec,&source),"marketplace":spec.get("marketplace").or_else(||source.get("marketplace"))}));
    }
    payload["scope"] = Value::String("plugin_delta".into());
    payload["plugins"] = Value::Array(plugins);
    payload["removed_plugins"] = Value::Array(removed);
    let revision = super::write_coordination::business_revision(&row.json.0.to_value())?;
    Ok(serde_json::json!({installed_id.to_string():revision}))
}

/// Source `capability_snapshot`: the stable desired state represented by a
/// payload. Signed download URLs and their expirations change on every build,
/// so they are excluded before comparing two snapshots.
#[must_use]
pub fn capability_snapshot(payload: &Value) -> Value {
    fn normalized_items(items: Option<&Value>, identity: &[&str]) -> Value {
        let mut values: Vec<(String, Value)> = items
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let Value::Object(item) = item else {
                            return None;
                        };
                        let mut projected = Map::new();
                        for (key, value) in item {
                            if key != "download_path" && key != "download_url_expires_at" {
                                projected.insert(key.clone(), value.clone());
                            }
                        }
                        let key = identity
                            .iter()
                            .map(|field| {
                                projected.get(*field).map_or_else(String::new, python_text)
                            })
                            .collect::<Vec<_>>()
                            .join("\u{1f}");
                        Some((key, Value::Object(projected)))
                    })
                    .collect()
            })
            .unwrap_or_default();
        values.sort_by(|left, right| left.0.cmp(&right.0));
        Value::Array(values.into_iter().map(|(_, value)| value).collect())
    }
    let mut snapshot = Map::new();
    snapshot.insert(
        "mode".to_string(),
        payload.get("mode").cloned().unwrap_or(Value::Null),
    );
    snapshot.insert(
        "scope".to_string(),
        payload.get("scope").cloned().unwrap_or(Value::Null),
    );
    snapshot.insert(
        "skills".to_string(),
        normalized_items(
            payload.get("skills"),
            &["installed_skill_id", "skill_id", "name"],
        ),
    );
    snapshot.insert(
        "plugins".to_string(),
        normalized_items(
            payload.get("plugins"),
            &["installed_plugin_id", "name", "marketplace"],
        ),
    );
    snapshot.insert(
        "mcps".to_string(),
        normalized_items(payload.get("mcps"), &["installed_mcp_id", "name"]),
    );
    Value::Object(snapshot)
}

/// Python `str(value or "")` for snapshot identity tuples.
fn python_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(value) => (if *value { "True" } else { "False" }).to_string(),
        Value::String(value) => value.clone(),
        other => other.to_string(),
    }
}

mod installed_reads;
use installed_reads::{installed_kind_rows, installed_kind_rows_for_ids};

/// `db.get(PluginRelease, id)`.
pub(super) async fn get_release<Q: MysqlExecutor>(
    query: &mut Q,
    id: i64,
) -> MysqlResult<Option<PluginReleaseRow>> {
    let sql =
        format!("SELECT {RELEASE_COLUMNS} FROM plugin_releases WHERE plugin_releases.id = {id}");
    query.fetch_optional(sql, ()).await
}

/// Source `_load_enabled_installed_skills`.
async fn load_installed_skills<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
) -> Result<Vec<Value>, BuildError> {
    let rows = installed_kind_rows(query, user_id, "InstalledSkill").await?;
    use crate::sql_support::StatementArg::{Int, Str};
    let mut arguments = Vec::new();
    let mut selects = Vec::new();
    for row in rows {
        let json = row.json.0.to_value();
        let reference = &json["spec"]["skillRef"];
        if !row.is_active || !is_enabled_install(&json) || !json_truthy(reference) {
            continue;
        }
        let ordinal = selects.len();
        selects.push(format!("(SELECT {ordinal} AS ord, CAST(? AS SIGNED) AS installed_id,
            id, user_id, name, namespace, json FROM kinds
            WHERE kind='Skill' AND user_id=? AND namespace=? AND name=? AND is_active=true LIMIT 1)"));
        arguments.extend([
            Int(row.id),
            Int(reference["user_id"].as_i64().unwrap_or(user_id)),
            Str(reference["namespace"].as_str().unwrap_or("default").into()),
            Str(reference["name"].as_str().unwrap_or_default().into()),
        ]);
    }
    if selects.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT * FROM ({}) skills ORDER BY ord",
        selects.join(" UNION ALL ")
    );
    let skills: Vec<ResolvedSkill> = query.fetch_all(sql, arguments).await?;
    let mut seen = std::collections::HashSet::new();
    Ok(skills
        .iter()
        .filter(|skill| seen.insert(skill.id))
        .map(skill_payload)
        .collect())
}

#[derive(brz_mysql::FromMysqlRow)]
struct ResolvedSkill {
    installed_id: i64,
    id: i64,
    user_id: i64,
    name: String,
    namespace: String,
    json: brz_mysql::Json<brz_json::OpaqueJson>,
}

fn skill_payload(skill: &ResolvedSkill) -> Value {
    let json = skill.json.0.to_value();
    let metadata = json.get("metadata");
    let name = metadata
        .and_then(|metadata| metadata.get("name"))
        .and_then(Value::as_str)
        .unwrap_or(&skill.name);
    let namespace = metadata
        .and_then(|metadata| metadata.get("namespace"))
        .and_then(Value::as_str)
        .unwrap_or(&skill.namespace);
    let file_hash = json
        .get("status")
        .and_then(|status| status.get("fileHash"))
        .and_then(Value::as_str);
    let mut payload = Map::new();
    payload.insert("id".to_string(), Value::from(skill.id));
    payload.insert("skill_id".to_string(), Value::from(skill.id));
    payload.insert(
        "installed_skill_id".to_string(),
        Value::from(skill.installed_id),
    );
    payload.insert("name".to_string(), Value::String(name.to_string()));
    payload.insert(
        "namespace".to_string(),
        Value::String(namespace.to_string()),
    );
    payload.insert("is_public".to_string(), Value::Bool(skill.user_id == 0));
    payload.insert(
        "bind_shells".to_string(),
        wegent_execution_preparation::skills::project_runtime_skill_shells(
            &json,
            skill.user_id,
            &skill.namespace,
            &skill.name,
        )
        .map_or(Value::Null, |shells| {
            Value::Array(shells.into_iter().map(Value::String).collect())
        }),
    );
    payload.insert(
        "content_hash".to_string(),
        file_hash.map_or(Value::Null, |hash| Value::String(format!("sha256:{hash}"))),
    );
    payload.insert(
        "download_path".to_string(),
        Value::String(format!(
            "/api/v1/kinds/skills/{}/download?namespace={namespace}",
            skill.id
        )),
    );
    Value::Object(payload)
}

/// Source `_load_installed_plugins`.
///
/// The source resolves the installed rows, then the device release overrides,
/// and only afterwards renders each payload: `_get_user_kind` per id, then the
/// per-plugin ownership and release reads inside `_plugin_payload`. Keep that
/// statement order; batching the reads changes the recorded dependency stream.
async fn load_installed_plugins<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    binding: Option<&DeviceBinding>,
) -> Result<Vec<Value>, BuildError> {
    let rows = installed_kind_rows(query, user_id, "InstalledPlugin").await?;
    resolve_plugin_payloads(query, user_id, device_id, rows, binding, None, None).await
}

/// `_load_installed_plugins(only_ids=...)`: the same desired-plugin payloads
/// restricted to one id list, used by the versioned recording.
#[allow(dead_code)]
pub(crate) async fn load_installed_plugins_for_ids<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    only_ids: &[i64],
    binding: Option<&DeviceBinding>,
) -> Result<Vec<Value>, BuildError> {
    load_installed_plugins_for_ids_with_devices(query, user_id, device_id, only_ids, None, binding)
        .await
}

/// `_load_installed_plugins(only_ids=...)` reusing a preloaded device identity
/// snapshot so per-installation receipt persistence avoids per-plugin device scans.
pub(crate) async fn load_installed_plugins_for_ids_with_devices<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    only_ids: &[i64],
    devices: Option<&DeviceIdentitySnapshot>,
    binding: Option<&DeviceBinding>,
) -> Result<Vec<Value>, BuildError> {
    let rows = installed_kind_rows_for_ids(query, user_id, "InstalledPlugin", only_ids).await?;
    resolve_plugin_payloads(query, user_id, device_id, rows, binding, devices, None).await
}

/// `_device_release_overrides`: preserve an exhausted retry's actual release.
#[allow(clippy::too_many_arguments)]
async fn device_release_overrides<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    installed_rows: &[InstalledKindRow],
    resolve_target: bool,
    binding: Option<&DeviceBinding>,
    devices: Option<&DeviceIdentitySnapshot>,
    delta: bool,
) -> Result<(HashMap<i64, i64>, bool), BuildError> {
    if device_id.is_empty() || installed_rows.is_empty() {
        return Ok((HashMap::new(), false));
    }
    let ids: Vec<_> = installed_rows
        .iter()
        .map(|installed| installed.id)
        .collect();
    let rows: Vec<PluginDeviceInstallationRow> = if delta {
        let filter = wegent_plugin_store::inline_installed_kind_filter(&ids);
        query.fetch_all(format!("SELECT {DEVICE_COLUMNS} FROM plugin_device_installations WHERE plugin_device_installations.user_id = {user_id} AND {filter}"),()).await?
    } else {
        let (filter, mut arguments) = crate::sql_support::id_in_clause("installed_kind_id", &ids);
        arguments.push(crate::sql_support::StatementArg::Int(user_id));
        let rows: Vec<PluginDeviceInstallationRow> = query.fetch_all(
        format!("SELECT {DEVICE_COLUMNS} FROM plugin_device_installations WHERE {filter} AND user_id=?"), arguments
    ).await?;
        rows
    };
    if rows.is_empty() {
        if let Some(binding) = binding {
            return Ok((HashMap::new(), binding.is_cloud()));
        }
        let cloud = resolve_target
            && match devices {
                Some(snapshot) => {
                    let canonical = snapshot.resolve_shared(user_id, device_id);
                    snapshot
                        .read_target_shared(user_id, &canonical)
                        .is_some_and(|(_, cloud)| cloud)
                }
                None => super::builtin_cloud::indexed_cloud_target(query, user_id, device_id)
                    .await?
                    .unwrap_or(false),
            };
        return Ok((HashMap::new(), cloud));
    }
    let mut owned_snapshot;
    let snapshot = match devices {
        Some(snapshot) => snapshot,
        None => {
            let identities = rows
                .iter()
                .map(|row| (user_id, row.device_id.clone()))
                .chain(std::iter::once((user_id, device_id.to_owned())))
                .collect();
            owned_snapshot = if delta {
                wegent_plugin_store::plugin_device_snapshot(query, user_id).await?
            } else {
                DeviceIdentitySnapshot::load_on(query, identities).await?
            };
            if let Some(binding) = binding {
                binding.pin_snapshot(&mut owned_snapshot);
            }
            &owned_snapshot
        }
    };
    let canonical_id = binding.map_or_else(
        || snapshot.resolve_shared(user_id, device_id),
        |binding| binding.canonical_id().to_owned(),
    );
    let target_is_cloud = binding.map_or_else(
        || {
            snapshot
                .read_target_shared(user_id, &canonical_id)
                .is_some_and(|(_, cloud)| cloud)
        },
        |binding| binding.is_cloud(),
    );
    let selected = coalesce_plugin_device_rows_resolved(rows, |owner, id| {
        snapshot.resolve_persisted_shared(owner, id)
    });
    let rows_by_installed: HashMap<i64, PluginDeviceInstallationRow> = selected
        .into_iter()
        .filter(|((_, canonical), _)| canonical == &canonical_id)
        .map(|((installed_id, _), row)| (installed_id, row))
        .collect();
    let mut overrides = HashMap::new();
    for installed in installed_rows {
        let Some(release_id) = integer_release_id(&installed.json.0.to_value()) else {
            continue;
        };
        if let Some(preserved) =
            auto_update_blocked_release_id(rows_by_installed.get(&installed.id), release_id)
        {
            overrides.insert(installed.id, preserved);
        }
    }
    Ok((overrides, target_is_cloud))
}

/// `_resolve_plugin_payloads` (`strict=True`, but unresolved ids only skip).
///
/// The source resolves every installed id first and only then renders the
/// payload comprehension, so the recorded stream has all `kinds` reads and
/// afterwards the per-plugin ownership and release reads.
async fn resolve_plugin_payloads<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    rows: Vec<InstalledKindRow>,
    binding: Option<&DeviceBinding>,
    devices: Option<&DeviceIdentitySnapshot>,
    delta: Option<Issue<'_>>,
) -> Result<Vec<Value>, BuildError> {
    let marked: std::collections::BTreeMap<_, _> = rows
        .iter()
        .filter_map(super::builtin_cloud::marked_row)
        .collect();
    let (overrides, target_is_cloud) = device_release_overrides(
        query,
        user_id,
        device_id,
        &rows,
        !marked.is_empty(),
        binding,
        devices,
        delta.is_some(),
    )
    .await?;
    let hidden = super::builtin_cloud::hidden_installations(query, target_is_cloud, marked).await?;
    let rows: Vec<_> = rows
        .into_iter()
        .filter(|row| !hidden.contains(&row.id))
        .collect();
    if let Some(mut dispatch) = delta {
        let mut plugins = Vec::new();
        for row in &rows {
            if row.is_active && is_synced_install(&row.json.0.to_value()) {
                plugins.push(
                    plugin_payload(
                        query,
                        row,
                        overrides.get(&row.id).copied(),
                        false,
                        Some(&mut dispatch),
                    )
                    .await?,
                );
            }
        }
        return Ok(plugins);
    }
    let prepared = rows
        .iter()
        .filter_map(|row| {
            let json = row.json.0.to_value();
            (row.is_active && is_synced_install(&json)).then(|| {
                plugin_payload::prepare(row, &json, overrides.get(&row.id).copied(), false)
            })
        })
        .collect();
    render_plugin_batch(query, user_id, prepared).await
}

/// `_plugin_payload`.
///
/// The source builds the payload, checks personal ownership (`owns_personal_
/// plugin`) when a cloud catalog id is present, and only then reads the release
/// row; each of those is one recorded read per plugin.
async fn plugin_payload<Q: MysqlExecutor>(
    query: &mut Q,
    installed: &InstalledKindRow,
    release_id_override: Option<i64>,
    local_http: bool,
    dispatch: Option<&mut Issue<'_>>,
) -> Result<Value, BuildError> {
    let json = installed.json.0.to_value();
    let mut payload = plugin_payload::prepare(installed, &json, release_id_override, local_http);
    if let Some(plugin_id) = payload.cloud_plugin_id()
        && super::personal_source::owns_personal_plugin(query, installed.user_id, plugin_id).await?
    {
        payload.mark_personal_source_owner();
    }
    let release = match payload.release_id() {
        Some(id) => get_release(query, id).await?,
        None => None,
    };
    let issued = match dispatch {
        Some(Issue::Delta(clock)) => dispatch_time(release.as_ref(), *clock).await?,
        Some(Issue::Full(keys)) => {
            keys.retain_key(installed.id, release.as_ref());
            None
        }
        None => None,
    };
    payload.render_at(release.as_ref(), issued)
}

/// `plugin_package_storage.presign_download`: a MinIO SigV4 query URL plus the
/// source's independent UTC expiry read.
fn presign_download(
    storage_key: &str,
    now: chrono::DateTime<Utc>,
) -> Result<(String, String), DependencyFailure> {
    let config = wegent_storage::plugin_package::plugin_storage_config();
    if config.host().is_empty() || config.access_key.is_empty() || config.secret_key.is_empty() {
        return Err(DependencyFailure(
            "MinIO configuration not set. Set ATTACHMENT_S3_ENDPOINT, \
             ATTACHMENT_S3_ACCESS_KEY, and ATTACHMENT_S3_SECRET_KEY environment variables."
                .to_string(),
        ));
    }

    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let url = s3_presign::presign(
        config.scheme(),
        config.host(),
        "GET",
        &format!("/{}/{}", config.bucket, storage_key.trim_start_matches('/')),
        &config.access_key,
        &config.secret_key,
        &config.region,
        &amz_date,
        PLUGIN_PACKAGE_URL_EXPIRES_SECONDS,
    );
    let expires_at = now + Duration::seconds(PLUGIN_PACKAGE_URL_EXPIRES_SECONDS as i64);
    Ok((
        url,
        expires_at.format("%Y-%m-%dT%H:%M:%S%.6f+00:00").to_string(),
    ))
}

/// A dependency failure the source renders as an unhandled 500.
pub struct DependencyFailure(pub String);

impl std::fmt::Display for DependencyFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::fmt::Debug for DependencyFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for DependencyFailure {}

/// Source `_plugin_payload_name`.
fn plugin_payload_name(
    installed: &InstalledKindRow,
    json: &Value,
    spec: &Map<String, Value>,
    source: &Map<String, Value>,
) -> String {
    let candidates = [
        source.get("pluginKey"),
        source.get("plugin"),
        spec.get("manifest")
            .and_then(|manifest| manifest.get("name")),
        json.get("metadata")
            .and_then(|metadata| metadata.get("name")),
    ];
    for candidate in candidates.into_iter().flatten() {
        if let Some(name) = candidate.as_str().filter(|name| !name.is_empty()) {
            return name.to_string();
        }
    }
    installed.name.clone()
}

/// `_load_enabled_installed_mcps`.
async fn load_installed_mcps<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
) -> Result<Vec<Value>, BuildError> {
    let rows = installed_kind_rows(query, user_id, "InstalledMCP").await?;
    let mut payloads = Vec::new();
    for installed in rows {
        let json = installed.json.0.to_value();
        if !installed.is_active || !is_enabled_install(&json) {
            continue;
        }
        let spec = object_or_empty(json.get("spec"));
        let mut payload = Map::new();
        payload.insert("installed_mcp_id".to_string(), Value::from(installed.id));
        payload.insert("name".to_string(), Value::String(installed.name.clone()));
        payload.insert(
            "display_name".to_string(),
            value_or_name(spec.get("displayName"), &installed.name),
        );
        payload.insert(
            "description".to_string(),
            spec.get("description")
                .cloned()
                .unwrap_or_else(|| Value::String(String::new())),
        );
        payload.insert(
            "source".to_string(),
            spec.get("source")
                .filter(|value| json_truthy(value))
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new())),
        );
        payload.insert(
            "server".to_string(),
            spec.get("server")
                .filter(|value| json_truthy(value))
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new())),
        );
        payloads.push(Value::Object(payload));
    }
    Ok(payloads)
}

/// `_is_enabled_install`: `spec.enabled` (default true) and the persisted
/// install state still `installed`.
fn is_enabled_install(json: &Value) -> bool {
    let spec = json.get("spec");
    let enabled = spec
        .and_then(|spec| spec.get("enabled"))
        .is_none_or(json_truthy);
    enabled && install_state(spec) == "installed"
}

/// `_should_sync_installed_plugin`: only the persisted install state matters.
fn is_synced_install(json: &Value) -> bool {
    install_state(json.get("spec")) == "installed"
}

fn install_state(spec: Option<&Value>) -> &str {
    spec.and_then(|spec| spec.get("installState"))
        .and_then(Value::as_str)
        .unwrap_or("installed")
}

/// Python truthiness for a JSON value.
fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(values) => !values.is_empty(),
        Value::Object(values) => !values.is_empty(),
    }
}

fn object_or_empty(value: Option<&Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(object)) if !object.is_empty() => object.clone(),
        _ => Map::new(),
    }
}

fn value_or_name(value: Option<&Value>, name: &str) -> Value {
    match value.filter(|value| json_truthy(value)) {
        Some(value) => value.clone(),
        None => Value::String(name.to_string()),
    }
}

/// `spec.releaseId` when it is an integer (`isinstance(release_id, int)`).
fn integer_release_id(json: &Value) -> Option<i64> {
    json.get("spec")
        .and_then(|spec| spec.get("releaseId"))
        .and_then(Value::as_i64)
}

/// `_device_release_overrides`'s `auto_update_blocked_release_id`.
fn auto_update_blocked_release_id(
    row: Option<&PluginDeviceInstallationRow>,
    desired_release_id: i64,
) -> Option<i64> {
    let row = row?;
    (row.state == "failed"
        && row.attempt_count >= AUTO_UPDATE_FAILURE_LIMIT
        && row.actual_release_id != 0
        && row.actual_release_id != desired_release_id
        && row.desired_release_id == desired_release_id)
        .then_some(row.actual_release_id)
}

/// `spec.pluginId or source.catalogItemId`, projected as an integer when the
/// source's `bool`/`int`/ASCII-decimal-string checks accept it.
fn cloud_plugin_id(spec: &Map<String, Value>, source: &Map<String, Value>) -> Option<i64> {
    let candidate = spec
        .get("pluginId")
        .filter(|value| json_truthy(value))
        .or_else(|| {
            source
                .get("catalogItemId")
                .filter(|value| json_truthy(value))
        })?;
    let value = match candidate {
        Value::Bool(_) => return None,
        Value::Number(number) => number.as_i64()?,
        Value::String(text)
            if text.is_ascii() && text.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            text.parse().ok()?
        }
        _ => return None,
    };
    (value > 0).then_some(value)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod batch_mysql_tests;

#[cfg(test)]
mod local_plugin_tests;

/// A delta includes tombstones only for owned, visible installs that no longer have a payload.
pub(super) async fn load_delta_plugins<Q: MysqlExecutor>(
    query: &mut Q,
    user: i64,
    device: &str,
    ids: &[i64],
    binding: Option<&DeviceBinding>,
    dispatch: Option<&DispatchClock>,
) -> Result<Vec<Value>, BuildError> {
    let rows = installed_reads::dispatched_kind_rows(query, user, "InstalledPlugin", ids).await?;
    resolve_plugin_payloads(
        query,
        user,
        device,
        rows,
        binding,
        None,
        Some(Issue::Delta(dispatch)),
    )
    .await
}

pub(super) async fn build_delta<Q: MysqlExecutor>(
    query: &mut Q,
    user: i64,
    device: &str,
    id: i64,
    binding: Option<&DeviceBinding>,
    dispatch: Option<&DispatchClock>,
) -> Result<Value, BuildError> {
    let plugins = load_delta_plugins(query, user, device, &[id], binding, dispatch).await?;
    let rows = installed_kind_rows_for_ids(query, user, "InstalledPlugin", &[id]).await?;
    let hidden = super::builtin_cloud::hidden_for_target(
        query,
        user,
        device,
        rows.iter()
            .filter_map(super::builtin_cloud::marked_row)
            .collect(),
        binding,
        None,
    )
    .await?;
    let mut removed = Vec::new();
    for row in rows {
        if !hidden.contains(&row.id) && plugins.iter().all(|p| p["installed_plugin_id"] != row.id) {
            let document = row.json.0.to_value();
            let spec = object_or_empty(document.get("spec"));
            let source = object_or_empty(spec.get("source"));
            removed.push(serde_json::json!({"installed_plugin_id":row.id,"name":plugin_payload_name(&row,&document,&spec,&source),"marketplace":spec.get("marketplace").or_else(||source.get("marketplace"))}));
        }
    }
    Ok(
        serde_json::json!({"scope":"plugin_delta","plugins":plugins,"mode":"merge","removed_plugins":removed}),
    )
}
