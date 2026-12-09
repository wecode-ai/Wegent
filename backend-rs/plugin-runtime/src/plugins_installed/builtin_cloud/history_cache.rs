//! Persistent candidate IDs, fenced by installation creation and rename commits.
use super::*;

#[derive(Default, FromMysqlRow)]
pub(super) struct Stamp {
    pub id: i64,
    pub epoch: i64,
    cache: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Cache {
    version: i64,
    epoch: i64,
    names: BTreeSet<String>,
    ids: BTreeSet<i64>,
}

pub(super) struct History {
    pub rows: Vec<InstalledKindRow>,
    pub stamp: Stamp,
    pub cold_ids: Option<BTreeSet<i64>>,
}

async fn stamp<Q: MysqlQuery>(query: &mut Q, user_id: i64) -> MysqlResult<Stamp> {
    Ok(query.fetch_optional(
        "SELECT id,COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0) AS epoch,CAST(JSON_EXTRACT(json,'$.spec.builtinCloudHistory') AS CHAR CHARACTER SET utf8mb4) AS cache FROM kinds WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true",
        (user_id,),
    ).await?.unwrap_or_default())
}

/// A cache stores every candidate, including inactive and currently invalid legacy rows.
pub(super) async fn load<Q: MysqlQuery>(query: &mut Q, user_id: i64) -> MysqlResult<History> {
    let stamp = stamp(query, user_id).await?;
    if stamp.epoch < 0 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    let names = legacy::installation_names();
    let cached = stamp
        .cache
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Cache>(raw).ok())
        .filter(|cache| {
            cache.version == 1
                && cache.epoch == stamp.epoch
                && cache.names == names
                && cache.ids.iter().all(|id| *id > 0)
        });
    if let Some(cache) = cached {
        let rows = if cache.ids.is_empty() {
            Vec::new()
        } else {
            let ids = vec!["?"; cache.ids.len()].join(",");
            let marks = vec!["?"; names.len()].join(",");
            let args = cache
                .ids
                .iter()
                .copied()
                .map(Int)
                .chain(std::iter::once(Int(user_id)))
                .chain(names.iter().cloned().map(Str))
                .collect::<Vec<_>>();
            query.fetch_all(format!("SELECT {KIND_COLUMNS} FROM kinds FORCE INDEX(PRIMARY) WHERE id IN ({ids}) AND user_id=? AND kind='InstalledPlugin' AND namespace='default' AND name IN ({marks}) ORDER BY id"), args).await?
        };
        if rows.len() == cache.ids.len() {
            return Ok(History {
                rows,
                stamp,
                cold_ids: None,
            });
        }
        // A missing or renamed ID requires authoritative reconstruction, never a default install.
    }
    let marks = vec!["?"; names.len()].join(",");
    let args = std::iter::once(Int(user_id))
        .chain(names.into_iter().map(Str))
        .collect::<Vec<_>>();
    let rows: Vec<InstalledKindRow> = query.fetch_all(format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE user_id=? AND kind='InstalledPlugin' AND namespace='default' AND name IN ({marks}) ORDER BY id"
    ), args).await?;
    let ids = rows.iter().map(|row| row.id).collect();
    Ok(History {
        rows,
        stamp,
        cold_ids: Some(ids),
    })
}

/// Only the outer, lease-free read publishes the cache, before any parent writes.
pub(super) async fn publish<M: Mysql, R: brz_redis::Redis>(
    mysql: &M,
    redis: Option<&R>,
    user_id: i64,
    history: &History,
) -> MysqlResult<()> {
    let Some(ids) = &history.cold_ids else {
        return Ok(());
    };
    if history.stamp.id == 0 {
        super::super::plugin_sync_protocol::ensure_sync_state(mysql, redis, user_id).await?;
    }
    let cache = Cache {
        version: 1,
        epoch: history.stamp.epoch,
        names: legacy::installation_names(),
        ids: ids.clone(),
    };
    let result = mysql.execute(
        "UPDATE kinds SET json=JSON_SET(json,'$.spec.builtinCloudHistory',CAST(? AS JSON),'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1),updated_at=NOW() WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true AND COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0)=?",
        (serde_json::to_string(&cache).expect("cache serializes"),user_id,history.stamp.epoch),
    ).await?;
    if result.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

/// Parent writes precede this account metadata CAS. A concurrent creator rolls them back.
pub(super) async fn commit<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
    epoch: i64,
    created: bool,
) -> MysqlResult<()> {
    let result = query.execute(
        "UPDATE kinds SET json=JSON_SET(json,'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1,'$.spec.historyMembershipRevision',?),updated_at=NOW() WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true AND COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0)=?",
        (epoch + i64::from(created),user_id,epoch),
    ).await?;
    if result.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

/// Catalog migrations invalidate only when a parent name actually changes.
pub(in crate::plugins_installed) async fn invalidate<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
) -> MysqlResult<()> {
    let result = query.execute(
        "UPDATE kinds SET json=JSON_SET(json,'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1,'$.spec.historyMembershipRevision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0)+1),updated_at=NOW() WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true",(user_id,),
    ).await?;
    if result.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}
