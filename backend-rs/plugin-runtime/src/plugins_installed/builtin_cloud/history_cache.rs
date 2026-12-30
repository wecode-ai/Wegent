//! Complete candidate IDs, fenced by the names shared with released writers.
use super::super::periodic_policy::ADVANCE_DESIRED;
use super::*;
use crate::sql_support::{ID_BATCH, StatementArg};

pub(super) mod refresh;
pub(super) use refresh::refresh;

#[derive(Default)]
pub(super) struct Stamp {
    pub id: i64,
    pub legacy_revision: i64,
    pub versions: BTreeMap<String, [i64; 2]>,
    cache: Option<String>,
}

#[derive(FromMysqlRow)]
struct StoredStamp {
    id: i64,
    legacy_counters: String,
    versions: String,
    cache: Option<String>,
    valid_maps: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cache {
    version: i64,
    legacy_revision: i64,
    names: BTreeSet<String>,
    versions: BTreeMap<String, [i64; 2]>,
    ids: BTreeSet<i64>,
}

pub(super) struct History {
    pub rows: Vec<InstalledKindRow>,
    pub stamp: Stamp,
    pub ids: BTreeSet<i64>,
}

pub(super) fn version_path(map: &str, name: &str) -> String {
    format!(
        "$.spec.{map}.{}",
        serde_json::to_string(name).expect("name serializes")
    )
}

fn version_expression() -> &'static str {
    "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,?)) AS SIGNED),0)"
}

fn integer_type_expression() -> &'static str {
    "COALESCE(JSON_TYPE(JSON_EXTRACT(json,?)) IN ('INTEGER','UNSIGNED INTEGER'),true)"
}

fn version_maps_guard() -> &'static str {
    "COALESCE(JSON_TYPE(JSON_EXTRACT(json,'$.spec.creationRevisions'))='OBJECT',true) AND COALESCE(JSON_TYPE(JSON_EXTRACT(json,'$.spec.historyMembershipRevisions'))='OBJECT',true)"
}

/// Only legacy writers advance this difference; tracked writes preserve it.
fn legacy_revision_expression() -> &'static str {
    "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0)-COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipTrackedRevision')) AS SIGNED),0)"
}

fn legacy_counter_guard(advancing: bool) -> String {
    let epoch = "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0)";
    let tracked = "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipTrackedRevision')) AS SIGNED),0)";
    let types = "COALESCE(JSON_TYPE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) IN ('INTEGER','UNSIGNED INTEGER'),true) AND COALESCE(JSON_TYPE(JSON_EXTRACT(json,'$.spec.historyMembershipTrackedRevision')) IN ('INTEGER','UNSIGNED INTEGER'),true)";
    let limit = if advancing { i64::MAX - 1 } else { i64::MAX };
    format!(
        "{types} AND ({epoch})>=0 AND ({tracked})>=0 AND ({tracked})<=({epoch}) AND ({epoch})<{limit}"
    )
}

/// Project only the fixed candidate names, never an account's entire version map.
pub(super) async fn stamp<Q: MysqlExecutor>(query: &mut Q, user_id: i64) -> MysqlResult<Stamp> {
    let names = legacy::installation_names();
    let mut args = Vec::new();
    let entries: Vec<_> = names
        .iter()
        .map(|name| {
            args.extend([
                Str(name.clone()),
                Str(version_path("creationRevisions", name)),
                Str(version_path("historyMembershipRevisions", name)),
            ]);
            "?,JSON_ARRAY(CAST(COALESCE(JSON_EXTRACT(json,?),'0') AS JSON),CAST(COALESCE(JSON_EXTRACT(json,?),'0') AS JSON))"
                .to_owned()
        })
        .collect();
    args.push(Int(user_id));
    let row: Option<StoredStamp> = query.fetch_optional(format!(
        "SELECT id,CAST(JSON_ARRAY(CAST(COALESCE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision'),'0') AS JSON),CAST(COALESCE(JSON_EXTRACT(json,'$.spec.historyMembershipTrackedRevision'),'0') AS JSON)) AS CHAR CHARACTER SET utf8mb4) AS legacy_counters,CAST(JSON_OBJECT({}) AS CHAR CHARACTER SET utf8mb4) AS versions,CAST(JSON_EXTRACT(json,'$.spec.builtinCloudHistoryV2') AS CHAR CHARACTER SET utf8mb4) AS cache,{} AS valid_maps FROM kinds WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true",
        entries.join(","), version_maps_guard()
    ), args).await?;
    let Some(row) = row else {
        return Ok(Stamp {
            versions: names.into_iter().map(|name| (name, [0, 0])).collect(),
            ..Default::default()
        });
    };
    if !row.valid_maps {
        return Err(coordination_error("plugin_write_conflict"));
    }
    let [legacy_epoch, tracked_epoch]: [i64; 2] = serde_json::from_str(&row.legacy_counters)
        .map_err(|_| coordination_error("plugin_write_conflict"))?;
    if legacy_epoch < 0
        || tracked_epoch < 0
        || tracked_epoch > legacy_epoch
        || legacy_epoch == i64::MAX
    {
        return Err(coordination_error("plugin_write_conflict"));
    }
    let versions: BTreeMap<String, [i64; 2]> = serde_json::from_str(&row.versions)
        .map_err(|_| coordination_error("plugin_write_conflict"))?;
    if versions
        .values()
        .flatten()
        .any(|value| *value < 0 || *value == i64::MAX)
    {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(Stamp {
        id: row.id,
        legacy_revision: legacy_epoch - tracked_epoch,
        versions,
        cache: row.cache,
    })
}

async fn rows<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    ids: &BTreeSet<i64>,
) -> MysqlResult<Vec<InstalledKindRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    query
        .fetch_all(rows_statement(), (brz_mysql::Json(ids), user_id))
        .await
}

// Drive lookups from cached IDs so a warm read never walks the account history.
pub(super) fn rows_statement() -> String {
    let columns = KIND_COLUMNS.replace(
        "kinds.is_active AS kinds_is_active",
        "COALESCE(kinds.is_active,false) AS kinds_is_active",
    );
    format!(
        "SELECT {columns} FROM {ID_BATCH}
        STRAIGHT_JOIN kinds ON kinds.id=targets.target_id
        WHERE user_id=? AND kind='InstalledPlugin' AND namespace='default' ORDER BY kinds.id"
    )
}

/// A cold cache is explicitly unavailable; a request never scans account history.
pub(super) async fn load<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
) -> MysqlResult<Option<History>> {
    let mut stamp = stamp(query, user_id).await?;
    let cached = stamp
        .cache
        .take()
        .and_then(|raw| serde_json::from_str::<Cache>(&raw).ok())
        .filter(|cache| {
            cache.version == 2
                && cache.legacy_revision == stamp.legacy_revision
                && cache.names == legacy::installation_names()
                && cache.versions == stamp.versions
                && cache.ids.iter().all(|id| *id > 0)
        });
    let Some(cache) = cached else { return Ok(None) };
    let rows = rows(query, user_id, &cache.ids).await?;
    if rows.len() != cache.ids.len() {
        return Ok(None);
    }
    Ok(Some(History {
        rows,
        stamp,
        ids: cache.ids,
    }))
}

fn version_fence(stamp: &Stamp) -> (String, Vec<StatementArg>) {
    let mut conditions = vec![
        legacy_counter_guard(false),
        version_maps_guard().to_owned(),
        format!("({})=?", legacy_revision_expression()),
    ];
    let mut args = vec![Int(stamp.legacy_revision)];
    for (name, versions) in &stamp.versions {
        for (map, expected) in ["creationRevisions", "historyMembershipRevisions"]
            .into_iter()
            .zip(versions)
        {
            conditions.push(format!(
                "{} AND {}=?",
                integer_type_expression(),
                version_expression()
            ));
            let path = version_path(map, name);
            args.extend([Str(path.clone()), Str(path), Int(*expected)]);
        }
    }
    (conditions.join(" AND "), args)
}

fn cache(history: &History) -> Cache {
    Cache {
        version: 2,
        legacy_revision: history.stamp.legacy_revision,
        names: legacy::installation_names(),
        versions: history.stamp.versions.clone(),
        ids: history.ids.clone(),
    }
}

/// Parent writes precede this metadata CAS; older creators use the same slots.
async fn store<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    history: &History,
    created: &[(String, i64)],
    write_cache: bool,
) -> MysqlResult<()> {
    if history
        .stamp
        .versions
        .keys()
        .cloned()
        .collect::<BTreeSet<_>>()
        != legacy::installation_names()
    {
        return Err(coordination_error("plugin_write_conflict"));
    }
    if !write_cache {
        return touch(query, user_id, &history.stamp).await;
    }
    let mut cache = cache(history);
    let mut changes = Vec::new();
    let mut args = Vec::new();
    for (name, id) in created {
        let versions = cache
            .versions
            .get_mut(name)
            .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
        if *id <= 0 {
            return Err(coordination_error("plugin_write_conflict"));
        }
        cache.ids.insert(*id);
        for (index, map) in ["creationRevisions", "historyMembershipRevisions"]
            .into_iter()
            .enumerate()
        {
            versions[index] = versions[index]
                .checked_add(1)
                .filter(|value| *value < i64::MAX)
                .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
            changes.push("?,?".to_owned());
            args.extend([Str(version_path(map, name)), Int(versions[index])]);
        }
    }
    let mut body = "JSON_SET(json,'$.spec.creationRevisions',COALESCE(JSON_EXTRACT(json,'$.spec.creationRevisions'),JSON_OBJECT()),'$.spec.historyMembershipRevisions',COALESCE(JSON_EXTRACT(json,'$.spec.historyMembershipRevisions'),JSON_OBJECT()))".to_owned();
    if !changes.is_empty() {
        body = format!("JSON_SET({body},{})", changes.join(","));
    }
    let (mut fence, fence_args) = version_fence(&history.stamp);
    if !created.is_empty() {
        fence.push_str(&format!(" AND {}", legacy_counter_guard(true)));
    }
    let tracked_change = if created.is_empty() {
        String::new()
    } else {
        format!(
            ",{ADVANCE_DESIRED},'$.spec.historyMembershipRevision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0)+1,'$.spec.historyMembershipTrackedRevision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipTrackedRevision')) AS SIGNED),0)+1"
        )
    };
    args.extend([
        Str(serde_json::to_string(&cache).expect("cache serializes")),
        Int(user_id),
    ]);
    args.extend(fence_args);
    let result = query.execute(format!(
        "UPDATE kinds SET json=JSON_SET({body},'$.spec.builtinCloudHistoryV2',CAST(? AS JSON),'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1{tracked_change}),updated_at=NOW() WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true AND {fence}"
    ), args).await?;
    if result.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

/// A settings or release update does not change candidate IDs or their versions.
async fn touch<Q: MysqlExecutor>(query: &mut Q, user_id: i64, stamp: &Stamp) -> MysqlResult<()> {
    let (fence, fence_args) = version_fence(stamp);
    let mut args = vec![Int(user_id)];
    args.extend(fence_args);
    let result = query.execute(format!(
        "UPDATE kinds SET json=JSON_SET(json,{ADVANCE_DESIRED},'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1),updated_at=NOW() WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true AND {fence}"
    ), args).await?;
    if result.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

pub(super) async fn publish<M: Mysql, R: brz_redis::Redis>(
    mysql: &M,
    redis: Option<&R>,
    user_id: i64,
    history: &History,
) -> MysqlResult<()> {
    if history.stamp.id == 0 {
        super::super::plugin_sync_protocol::ensure_sync_state(mysql, redis, user_id).await?;
    }
    store(&mut &*mysql, user_id, history, &[], true).await
}

pub(super) async fn commit<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    history: &History,
    created: &[(String, i64)],
) -> MysqlResult<()> {
    store(query, user_id, history, created, !created.is_empty()).await
}

/// Only the actual old/new installation names advance their membership slots.
pub(in crate::plugins_installed) async fn invalidate<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    names: &BTreeSet<String>,
) -> MysqlResult<()> {
    if names.is_empty() {
        return Ok(());
    }
    let mut changes = Vec::new();
    let mut args = Vec::new();
    let mut guards = vec![legacy_counter_guard(true), version_maps_guard().to_owned()];
    let mut guard_args = Vec::new();
    for name in names {
        let path = version_path("historyMembershipRevisions", name);
        changes.push(format!("?,{}+1", version_expression()));
        args.extend([Str(path.clone()), Str(path.clone())]);
        guards.push(format!(
            "{} AND {}>=0 AND {}<{}",
            integer_type_expression(),
            version_expression(),
            version_expression(),
            i64::MAX - 1
        ));
        guard_args.extend([Str(path.clone()), Str(path.clone()), Str(path)]);
    }
    args.push(Int(user_id));
    args.extend(guard_args);
    let result = query.execute(format!(
        "UPDATE kinds SET json=JSON_SET(JSON_SET(json,'$.spec.historyMembershipRevisions',COALESCE(JSON_EXTRACT(json,'$.spec.historyMembershipRevisions'),JSON_OBJECT())),{},{ADVANCE_DESIRED},'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1,'$.spec.historyMembershipRevision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0)+1,'$.spec.historyMembershipTrackedRevision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipTrackedRevision')) AS SIGNED),0)+1),updated_at=NOW() WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true AND {}", changes.join(","), guards.join(" AND ")
    ), args).await?;
    if result.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}
