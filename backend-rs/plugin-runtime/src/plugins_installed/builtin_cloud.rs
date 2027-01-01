//! Default cloud installations share the ordinary account plugin lifecycle.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

use super::plugin_sync_protocol::{WRITE_BUDGET, retry_plugin_receipt};
use super::write_coordination::{
    PluginWriteLease, business_revision, coordination_error, installation_write_revision,
};
use crate::plugins_marketplace::db::{
    InstalledKindRow, KIND_COLUMNS, PLUGIN_COLUMNS, PluginReleaseRow, PluginRow,
};
use crate::sql_support::StatementArg::{Int, Str};
use crate::{PluginState, auth::RuntimeAccount, http_compat::FastApiError};
use brz_mysql::MysqlExecutor;
use brz_mysql::{
    FromMysqlRow, Mysql, MysqlIsolationLevel, MysqlResult, MysqlTransaction,
    MysqlTransactionOptions,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::time::Instant;

const OFFICIAL_CATALOG: &str = "wework-official";

pub(super) mod history_cache;
mod legacy;
pub(super) use legacy::kind_name as legacy_kind_name;
pub(super) use legacy::manual_installations_on as legacy_manual_installations_on;

/// The desktop package manifest is the sole registry of default bundled names.
pub fn builtin_plugin_names() -> &'static BTreeSet<String> {
    static NAMES: OnceLock<BTreeSet<String>> = OnceLock::new();
    NAMES.get_or_init(|| {
        let catalog: Value = serde_json::from_str(include_str!("../../../../wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json"))
            .expect("bundled plugin catalog must be valid JSON");
        catalog["plugins"].as_array().expect("bundled plugin entries")
            .iter().filter(|entry| entry["policy"]["installation"] == "INSTALLED_BY_DEFAULT")
            .filter_map(|entry| entry["name"].as_str().map(str::to_owned)).collect()
    })
}

fn official_builtin(plugin: &PluginRow) -> bool {
    plugin.owner_user_id == 0
        && plugin.catalog_namespace == OFFICIAL_CATALOG
        && builtin_plugin_names().contains(&plugin.slug)
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReconcileRequest {
    device_id: String,
    device_record_id: i64,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReconcileResponse {
    #[serde(skip)]
    pub(super) deferred: bool,
    created_count: usize,
    updated_count: usize,
    skipped_count: usize,
}

#[brz_http_server::post("/api/plugins/builtin/reconcile")]
async fn reconcile_builtin_plugins(
    #[inject(state)] state: &PluginState,
    #[auth] user: RuntimeAccount,
    #[header("x-request-id")] request_id: Option<&str>,
    body: ReconcileRequest,
) -> Result<ReconcileResponse, FastApiError> {
    if !valid_device_target(&body) {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_DEVICE_ID",
        ));
    }
    let user_id = i64::from(user.id);
    reconcile_or_defer(
        state,
        user_id,
        body,
        request_id.unwrap_or_default().to_owned(),
    )
    .await
    .map_err(|error| match &error {
        brz_mysql::MysqlError::InvalidQuery { reason }
            if reason == "BUILTIN_CLOUD_DEVICE_REQUIRED" =>
        {
            FastApiError::detail(brz_http_server::StatusCode::FORBIDDEN, reason)
        }
        _ => super::write_coordination::http_error(error),
    })
}

/// The ordinary device reconcile is also used by already deployed cloud Runtimes.
#[cfg(test)]
pub(crate) async fn reconcile_bound(
    mysql: brz_mysql::MysqlService,
    redis: Option<brz_redis::RedisService>,
    user_id: i64,
    binding: &crate::device_identity::DeviceBinding,
    request_id: &str,
) -> MysqlResult<ReconcileResponse> {
    if !binding.is_cloud() {
        return Ok(ReconcileResponse::default());
    }
    reconcile_owned(
        mysql,
        redis,
        std::sync::Arc::default(),
        user_id,
        ReconcileRequest {
            device_id: binding.canonical_id().to_owned(),
            device_record_id: binding.record_id(),
        },
        request_id.to_owned(),
    )
    .await
}

const HISTORY_PENDING: &str = "builtin_history_pending";

/// Cold work belongs to the startup-owned device worker, never an HTTP request.
async fn reconcile_or_defer(
    state: &PluginState,
    user_id: i64,
    body: ReconcileRequest,
    request_id: String,
) -> MysqlResult<ReconcileResponse> {
    let result = reconcile_owned(
        state.mysql.clone(),
        state.redis.clone(),
        std::sync::Arc::clone(&state.write_tracker),
        user_id,
        body.clone(),
        request_id,
    )
    .await;
    if !matches!(&result, Err(brz_mysql::MysqlError::InvalidQuery { reason }) if reason == HISTORY_PENDING)
    {
        return result;
    }
    let binding = owned_binding(state, user_id, body.device_record_id)
        .await?
        .filter(|binding| binding.is_cloud())
        .ok_or_else(|| coordination_error("BUILTIN_CLOUD_DEVICE_REQUIRED"))?;
    state
        .builtin_history
        .request(user_id, binding.record_id(), binding.canonical_id())?;
    Ok(ReconcileResponse {
        deferred: true,
        skipped_count: builtin_plugin_names().len(),
        ..Default::default()
    })
}

async fn owned_binding(
    state: &PluginState,
    user_id: i64,
    record_id: i64,
) -> MysqlResult<Option<crate::device_identity::DeviceBinding>> {
    let row: Option<crate::device_identity::DeviceKindRow> = state.mysql.fetch_optional(
        "SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds WHERE id=? AND user_id=? AND kind='Device' AND namespace='default' AND is_active=true", (record_id,user_id)
    ).await?;
    Ok(row
        .as_ref()
        .and_then(|row| crate::device_identity::DeviceBinding::from_owned_record(user_id, row)))
}

/// Account admission and cancellation are owned by the existing Socket.IO workers.
#[tracing::instrument(name = "plugins.builtin_history.refresh", skip_all, fields(user_id))]
pub async fn refresh_builtin_history(state: &PluginState, user_id: i64) -> MysqlResult<bool> {
    let tracker = std::sync::Arc::clone(&state.write_tracker);
    let mysql = state.mysql.clone();
    let redis = state.redis.clone();
    super::write_coordination::complete_plugin_write(&tracker, async move {
        history_cache::refresh(&mysql, redis.as_ref(), user_id).await
    })
    .await
}

/// A deferred device retains its exact owned record identity across the cold scan.
pub async fn reconcile_builtin_for_device(
    state: &PluginState,
    user_id: i64,
    record_id: i64,
    device_id: &str,
) -> MysqlResult<()> {
    let binding = owned_binding(state, user_id, record_id)
        .await?
        .filter(|binding| binding.is_cloud() && binding.canonical_id() == device_id)
        .ok_or_else(|| coordination_error("device_binding_changed"))?;
    reconcile_owned(
        state.mysql.clone(),
        state.redis.clone(),
        std::sync::Arc::clone(&state.write_tracker),
        user_id,
        ReconcileRequest {
            device_id: binding.canonical_id().to_owned(),
            device_record_id: binding.record_id(),
        },
        "builtin-history-ready".to_owned(),
    )
    .await
    .map(|_| ())
}

pub(crate) async fn reconcile_state_bound(
    state: &PluginState,
    user_id: i64,
    binding: &crate::device_identity::DeviceBinding,
    request_id: &str,
) -> MysqlResult<ReconcileResponse> {
    if !binding.is_cloud() {
        return Ok(ReconcileResponse::default());
    }
    reconcile_or_defer(
        state,
        user_id,
        ReconcileRequest {
            device_id: binding.canonical_id().to_owned(),
            device_record_id: binding.record_id(),
        },
        request_id.to_owned(),
    )
    .await
}

pub(super) fn request_id_hash(request_id: &str) -> String {
    if request_id.is_empty() {
        String::new()
    } else {
        format!("{:x}", Sha256::digest(request_id.as_bytes()))
    }
}

async fn reconcile_owned(
    mysql: brz_mysql::MysqlService,
    redis: Option<brz_redis::RedisService>,
    write_tracker: std::sync::Arc<super::write_coordination::PluginWriteTracker>,
    user_id: i64,
    body: ReconcileRequest,
    request_id: String,
) -> MysqlResult<ReconcileResponse> {
    let request_id_hash = request_id_hash(&request_id);
    super::write_coordination::complete_plugin_write(&write_tracker, async move {
        let started = Instant::now();
        tracing::info!(
            %request_id_hash, user_id, device_record_id = body.device_record_id,
            "builtin_cloud_reconcile_start"
        );
        let result = reconcile(
            &mysql,
            redis.as_ref(),
            user_id,
            body.device_id.trim(),
            body.device_record_id,
        )
        .await;
        let error_code = result
            .as_ref()
            .err()
            .map(|error| match error {
                brz_mysql::MysqlError::InvalidQuery { reason }
                    if reason == "BUILTIN_CLOUD_DEVICE_REQUIRED" || reason == HISTORY_PENDING =>
                {
                    reason.as_str()
                }
                _ => super::write_coordination::plugin_write_error_code(error)
                    .unwrap_or("database_error"),
            })
            .unwrap_or("");
        tracing::info!(
            %request_id_hash, user_id, device_record_id = body.device_record_id,
            success = result.is_ok(), error_code,
            created_count = result.as_ref().map_or(0, |value| value.created_count),
            updated_count = result.as_ref().map_or(0, |value| value.updated_count),
            skipped_count = result.as_ref().map_or(0, |value| value.skipped_count),
            elapsed_ms = started.elapsed().as_millis() as u64,
            "builtin_cloud_reconcile_finish"
        );
        result
    })
    .await
}

fn valid_device_target(body: &ReconcileRequest) -> bool {
    !body.device_id.trim().is_empty()
        && body.device_id.chars().nth(255).is_none()
        && body.device_record_id > 0
}

async fn owned_cloud_record<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    record_id: i64,
) -> MysqlResult<bool> {
    read_cloud_record(query, user_id, device_id, record_id, false).await
}

async fn read_cloud_record<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
    record_id: i64,
    lock: bool,
) -> MysqlResult<bool> {
    let row: Option<crate::device_identity::DeviceKindRow> = query.fetch_optional(
        format!("SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds WHERE id=? AND user_id=? AND kind='Device' AND namespace='default' AND is_active=true{}",if lock { " FOR UPDATE" } else { "" }),
        (record_id,user_id),
    ).await?;
    Ok(row.is_some_and(|row| {
        matches!(
            row.json["spec"]["deviceType"].as_str(),
            Some("cloud" | "remote")
        ) && (crate::device_identity::device_identity_ids(&row)
            .iter()
            .any(|alias| alias == device_id)
            || row.json["spec"]["cloudConfig"]["deviceId"].as_str() == Some(device_id)
            || crate::device_identity::identity_from_device(&row).is_some_and(|identity| {
                identity.runtime_device_id == device_id || identity.logical_device_id == device_id
            }))
    }))
}

/// These callers already hold a canonical Device name; do not resolve every account alias again.
pub(super) async fn indexed_cloud_target<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<Option<bool>> {
    #[derive(FromMysqlRow)]
    struct TargetType {
        device_type: Option<String>,
    }
    let target: Option<TargetType> = if let Some(record_id) =
        crate::device_identity::record_id_from_route(device_id)
    {
        let row: Option<TargetType> = query.fetch_optional("SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.deviceType')) AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci AS device_type FROM kinds WHERE id=? AND user_id=? AND kind='Device' AND namespace='default' AND is_active=true",(record_id,user_id)).await?;
        row.filter(|row| row.device_type.as_deref() == Some("app"))
    } else {
        query.fetch_optional(
            "SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.deviceType')) AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci AS device_type FROM kinds WHERE user_id=? AND kind='Device' AND namespace='default' AND name=? AND is_active=true LIMIT 1",
            (user_id,device_id),
        ).await?
    };
    Ok(target.map(|row| matches!(row.device_type.as_deref(), Some("cloud" | "remote"))))
}

struct Snapshot {
    plugins: Vec<PluginRow>,
    releases: BTreeMap<i64, PluginReleaseRow>,
    installations: BTreeMap<String, InstalledKindRow>,
    history: history_cache::History,
}

async fn load_snapshot<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
) -> MysqlResult<Option<Snapshot>> {
    let names = builtin_plugin_names();
    let marks = vec!["?"; names.len()].join(",");
    let plugins: Vec<PluginRow> = query.fetch_all(format!(
        "SELECT {PLUGIN_COLUMNS} FROM plugins WHERE catalog_namespace='wework-official' AND owner_user_id=0 AND slug IN ({marks}) AND status='published'"
    ), names.iter().cloned().collect::<Vec<_>>()).await?;
    let release_ids: Vec<_> = plugins
        .iter()
        .map(|plugin| plugin.latest_release_id)
        .filter(|id| *id > 0)
        .collect();
    let releases = crate::plugins_marketplace::db::list_release_rows_by_ids_on(query, &release_ids)
        .await?
        .into_iter()
        .map(|release| (release.id, release))
        .collect();
    let Some(mut history) = history_cache::load(query, user_id).await? else {
        return Ok(None);
    };
    let catalogs = legacy::referenced_catalogs(query, &history.rows).await?;
    let rows: Vec<_> = std::mem::take(&mut history.rows)
        .into_iter()
        .chain(catalogs)
        .collect();
    let existing_catalog_ids = legacy::existing_modern_catalogs(query, &plugins, &rows).await?;
    let installations = legacy::installations(&plugins, rows, &existing_catalog_ids);
    Ok(Some(Snapshot {
        plugins,
        releases,
        installations,
        history,
    }))
}

struct Mutation {
    id: Option<i64>,
    name: String,
    document: Value,
    revision: i64,
    write_revision: i64,
}

fn automatic_release(document: &Value) -> bool {
    let spec = &document["spec"];
    spec["updatePolicy"] == "auto"
        && spec["sourcePayload"]["connectionBundle"] != true
        && spec["sourcePayload"]["confirmedRelease"].is_null()
}

/// A retained inactive installation is the opt-out; defaults never reactivate it.
fn plan(snapshot: &Snapshot) -> MysqlResult<(Vec<Mutation>, ReconcileResponse)> {
    let mut mutations = Vec::new();
    let mut response = ReconcileResponse {
        skipped_count: builtin_plugin_names().len(),
        ..Default::default()
    };
    for plugin in &snapshot.plugins {
        if !official_builtin(plugin) {
            continue;
        }
        let Some(release) = snapshot
            .releases
            .get(&plugin.latest_release_id)
            .filter(|release| {
                release.plugin_id == plugin.id
                    && release.status == "ready"
                    && release.scan_status == "passed"
            })
        else {
            continue;
        };
        let canonical = super::auto_update::kind_name(OFFICIAL_CATALOG, &plugin.slug);
        let current = snapshot.installations.get(&canonical);
        let old = current.map(|row| row.json.0.to_value());
        let name = current.map(|row| row.name.clone()).unwrap_or(canonical);
        if current.is_some_and(|row| !row.is_active)
            || old
                .as_ref()
                .is_some_and(|doc| doc["spec"]["installState"] == "uninstalled")
        {
            continue;
        }
        let recover_failed = old
            .as_ref()
            .is_some_and(|doc| doc["spec"]["installState"] == "failed");
        if let Some(doc) = &old {
            // Do not take over a conflicting installation, or replace a manually selected release.
            if doc["spec"]["pluginId"].as_i64() != Some(plugin.id) {
                continue;
            }
            if (!automatic_release(doc) || doc["spec"]["releaseId"] == release.id)
                && doc["spec"]["sourcePayload"]["builtinCloud"] == true
                && !recover_failed
            {
                continue;
            }
        }
        let advance_release = old
            .as_ref()
            .is_none_or(|doc| automatic_release(doc) && doc["spec"]["releaseId"] != release.id);
        let mut document = if advance_release {
            super::auto_update::release_payload(plugin, release, old.as_ref())
        } else {
            old.clone()
                .expect("an existing installation only needs its server marker")
        };
        document["spec"]["sourcePayload"]["builtinCloud"] = json!(true);
        document["metadata"]["name"] = json!(name);
        if recover_failed {
            document["spec"]["installState"] = json!("installed");
            document["status"]["state"] = json!("PendingSync");
        }
        let revision = old
            .as_ref()
            .map(business_revision)
            .transpose()?
            .unwrap_or(0);
        let write_revision = old
            .as_ref()
            .map(installation_write_revision)
            .transpose()?
            .unwrap_or(0);
        document["spec"]["revision"] = json!(revision + 1);
        document["spec"]["writeRevision"] = json!(write_revision + 1);
        mutations.push(Mutation {
            id: current.map(|row| row.id),
            name,
            document,
            revision,
            write_revision,
        });
        if current.is_some() {
            response.updated_count += 1;
        } else {
            response.created_count += 1;
        }
        response.skipped_count -= 1;
    }
    Ok((mutations, response))
}

/// Registration already writes these names. Wait without retaining partial
/// groups or a database connection, then share the remaining transaction budget.
pub(super) async fn acquire_reconcile_lease<'a, R: brz_redis::Redis>(
    redis: Option<&'a R>,
    user_id: i64,
    names: &[String],
    deadline: Instant,
) -> MysqlResult<PluginWriteLease<'a, R>> {
    let mut lease = retry_plugin_receipt(deadline, || {
        PluginWriteLease::acquire_receipt_names_until(redis, user_id, names.to_vec(), deadline)
    })
    .await?;
    lease.deadline = lease.deadline.min(deadline);
    Ok(lease)
}

#[tracing::instrument(name = "plugins.builtin_cloud.reconcile", skip_all, fields(user_id))]
async fn reconcile<M: Mysql, R: brz_redis::Redis>(
    mysql: &M,
    redis: Option<&R>,
    user_id: i64,
    device_id: &str,
    device_record_id: i64,
) -> MysqlResult<ReconcileResponse> {
    if !owned_cloud_record(&mut &*mysql, user_id, device_id, device_record_id).await? {
        return Err(coordination_error("BUILTIN_CLOUD_DEVICE_REQUIRED"));
    }
    let deadline = Instant::now() + WRITE_BUDGET;
    let snapshot = tokio::time::timeout_at(
        deadline,
        retry_plugin_receipt(deadline, || async {
            load_snapshot(&mut &*mysql, user_id)
                .await?
                .ok_or_else(|| coordination_error(HISTORY_PENDING))
        }),
    )
    .await
    .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))?;
    let (pending, response) = plan(&snapshot)?;
    if pending.is_empty() {
        return Ok(response);
    }
    tokio::time::timeout_at(
        deadline,
        super::plugin_sync_protocol::ensure_sync_state(mysql, redis, user_id),
    )
    .await
    .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))?;
    let lease = acquire_reconcile_lease(
        redis,
        user_id,
        &pending
            .iter()
            .map(|item| item.name.clone())
            .collect::<Vec<_>>(),
        deadline,
    )
    .await?;
    let operation_failed = AtomicBool::new(false);
    let outcome = tokio::time::timeout_at(
        lease.deadline,
        mysql.with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |tx| {
                let result = async {
                    lease.verify_owned().await?;
                    let mut query = &mut *tx;
                    if !read_cloud_record(&mut query, user_id, device_id, device_record_id, true)
                        .await?
                    {
                        return Err(coordination_error("BUILTIN_CLOUD_DEVICE_REQUIRED"));
                    }
                    let snapshot = load_snapshot(&mut query, user_id)
                        .await?
                        .ok_or_else(|| coordination_error(HISTORY_PENDING))?;
                    let (mutations, mut response) = plan(&snapshot)?;
                    // Newly published defaults discovered while waiting are handled on the next pass.
                    let owned: BTreeSet<_> =
                        pending.iter().map(|item| item.name.as_str()).collect();
                    let mutations: Vec<_> = mutations
                        .into_iter()
                        .filter(|item| owned.contains(item.name.as_str()))
                        .collect();
                    response.created_count =
                        mutations.iter().filter(|item| item.id.is_none()).count();
                    response.updated_count = mutations.len() - response.created_count;
                    response.skipped_count = builtin_plugin_names().len() - mutations.len();
                    let created = write_mutations(tx, user_id, &mutations).await?;
                    if !mutations.is_empty() {
                        let mut query = &mut *tx;
                        history_cache::commit(&mut query, user_id, &snapshot.history, &created)
                            .await?;
                    }
                    lease.verify_owned().await?;
                    Ok(response)
                }
                .await;
                operation_failed.store(result.is_err(), Ordering::Relaxed);
                result
            },
        ),
    )
    .await;
    if can_release_reconcile_lease(&outcome, operation_failed.load(Ordering::Relaxed)) {
        lease.release().await;
    }
    outcome.unwrap_or_else(|_| Err(coordination_error("plugin_write_lease_lost")))
}

fn can_release_reconcile_lease<T>(
    outcome: &Result<MysqlResult<T>, tokio::time::error::Elapsed>,
    operation_failed: bool,
) -> bool {
    match outcome {
        Ok(Ok(_)) => true,
        Ok(Err(
            brz_mysql::MysqlError::QueryTimedOut
            | brz_mysql::MysqlError::TransactionRollback { .. },
        ))
        | Err(_) => false,
        // brz-mysql returns the callback's original error only after a
        // successful rollback. BEGIN/COMMIT failures have no such guarantee.
        Ok(Err(_)) => operation_failed,
    }
}

/// Both installation revisions advance in one batched CAS, sharing the desktop writer fences.
async fn write_mutations(
    tx: &mut impl MysqlTransaction,
    user_id: i64,
    mutations: &[Mutation],
) -> MysqlResult<Vec<(String, i64)>> {
    let mut updates = Vec::new();
    let mut inserts = Vec::new();
    let mut update_args = Vec::new();
    for item in mutations {
        let document = item.document.to_string();
        if let Some(id) = item.id {
            // Type the document before UNION materializes its derived table;
            // a bare bound string can be truncated to the inferred VARCHAR width.
            updates.push(
                "SELECT ? AS id, ? AS name, CAST(? AS JSON) AS document, ? AS revision, ? AS write_revision",
            );
            update_args.extend([
                Int(id),
                Str(item.name.clone()),
                Str(document),
                Int(item.revision),
                Int(item.write_revision),
            ]);
        } else {
            inserts.push((item.name.clone(), document));
        }
    }
    if !updates.is_empty() {
        update_args.push(Int(user_id));
        let result = tx.execute(format!("UPDATE kinds JOIN ({}) AS changes ON kinds.id=changes.id SET kinds.json=CAST(changes.document AS JSON),kinds.updated_at=NOW() WHERE kinds.user_id=? AND kinds.kind='InstalledPlugin' AND kinds.namespace='default' AND kinds.name=changes.name AND kinds.is_active=true AND COALESCE(JSON_EXTRACT(kinds.json,'$.spec.revision'),0)=changes.revision AND COALESCE(JSON_EXTRACT(kinds.json,'$.spec.writeRevision'),0)=changes.write_revision", updates.join(" UNION ALL ")), update_args).await?;
        if result.rows_affected != updates.len() as u64 {
            return Err(coordination_error("plugin_write_conflict"));
        }
    }
    // The domain has at most seven defaults. Retrieve each actual generated ID;
    // deriving IDs from a batch would assume auto_increment_increment=1.
    let mut created = Vec::with_capacity(inserts.len());
    for (name, document) in inserts {
        let result = tx.execute("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,'InstalledPlugin',?,'default',?,true,NOW(),NOW())", (user_id,name.as_str(),document)).await?;
        let id = i64::try_from(result.last_insert_id)
            .map_err(|_| coordination_error("plugin_write_conflict"))?;
        if id <= 0 {
            return Err(coordination_error("plugin_write_conflict"));
        }
        created.push((name, id));
    }
    Ok(created)
}

#[derive(FromMysqlRow)]
struct OfficialId {
    id: i64,
}

/// Validate the server marker against authoritative catalog ownership in one read.
pub(super) async fn hidden_installations<Q: MysqlExecutor>(
    query: &mut Q,
    target_is_cloud: bool,
    marked: BTreeMap<i64, i64>,
) -> MysqlResult<BTreeSet<i64>> {
    if target_is_cloud || marked.is_empty() {
        return Ok(BTreeSet::new());
    }
    let ids: BTreeSet<_> = marked.values().copied().collect();
    let marks = vec!["?"; ids.len()].join(",");
    let names = builtin_plugin_names();
    let name_marks = vec!["?"; names.len()].join(",");
    let args = ids
        .into_iter()
        .map(Int)
        .chain(names.iter().cloned().map(Str))
        .collect::<Vec<_>>();
    let official: Vec<OfficialId> = query.fetch_all(format!("SELECT id FROM plugins WHERE id IN ({marks}) AND owner_user_id=0 AND catalog_namespace='wework-official' AND slug IN ({name_marks})"), args).await?;
    if official.is_empty() {
        return Ok(BTreeSet::new());
    }
    let official: BTreeSet<_> = official.into_iter().map(|row| row.id).collect();
    Ok(marked
        .into_iter()
        .filter_map(|(id, plugin)| official.contains(&plugin).then_some(id))
        .collect())
}

/// Keep target selection identical for pending rows, legacy receipts and payloads.
pub(super) async fn hidden_for_target<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    canonical_device_id: &str,
    marked: BTreeMap<i64, i64>,
    binding: Option<&crate::device_identity::DeviceBinding>,
    devices: Option<&crate::device_identity::DeviceIdentitySnapshot>,
) -> MysqlResult<BTreeSet<i64>> {
    if marked.is_empty() {
        return Ok(BTreeSet::new());
    }
    let cloud = match binding {
        Some(binding) => binding.is_cloud(),
        None => match devices {
            Some(snapshot) => snapshot
                .read_target_shared(user_id, canonical_device_id)
                .is_some_and(|(_, cloud)| cloud),
            None => indexed_cloud_target(query, user_id, canonical_device_id)
                .await?
                .unwrap_or(false),
        },
    };
    hidden_installations(query, cloud, marked).await
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct MarkerDocument {
    spec: MarkerSpec,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct MarkerSpec {
    plugin_id: Option<i64>,
    source_payload: MarkerPayload,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct MarkerPayload {
    builtin_cloud: bool,
}

pub(super) fn marked_row(row: &InstalledKindRow) -> Option<(i64, i64)> {
    let document = row.json.0.project::<MarkerDocument>()?;
    document
        .spec
        .source_payload
        .builtin_cloud
        .then_some((row.id, document.spec.plugin_id?))
}
pub(super) fn marked_value(id: i64, document: &Value) -> Option<(i64, i64)> {
    if document["spec"]["sourcePayload"]["builtinCloud"] != true {
        return None;
    }
    Some((id, document["spec"]["pluginId"].as_i64()?))
}

#[cfg(test)]
pub(super) mod tests;
