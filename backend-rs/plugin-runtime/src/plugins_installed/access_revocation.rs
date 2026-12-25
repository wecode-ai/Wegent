// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The catalog row excludes new installs until grants and device removals commit.
use super::*;
use crate::plugins_installed::write_coordination::{
    ACQUIRE_WAIT, business_revision, installation_write_revision,
};
use crate::plugins_marketplace::db::INSTALLED_PLUGIN_ID;
use brz_mysql::MysqlResult;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub(super) type Recipient = (i64, i64, String, Value);

pub(super) struct AliasSnapshot {
    last_id: i64,
    ids_json: String,
}

// Former group members cannot be found from today's roster. Discover their aliases
// once before directory I/O, including inactive aliases a concurrent install can revive.
async fn discover_aliases(
    tx: &mut MysqlTransactionService,
    edit: &mut Edit<'_>,
    name: &str,
) -> MysqlResult<Vec<i64>> {
    let rows: Vec<(i64, Option<i64>, Option<i64>)> = tx
        .fetch_all(
            format!(
                "SELECT boundary.last_id, IF(k.is_active,k.user_id,NULL), IF(k.name<>?,k.id,NULL) \
                 FROM (SELECT COALESCE(MAX(id),0) AS last_id FROM kinds) boundary \
                 LEFT JOIN kinds k ON k.kind='InstalledPlugin' AND k.namespace='default' \
                 AND (k.is_active=true OR k.name<>?) AND k.user_id<>? \
                 AND {INSTALLED_PLUGIN_ID}=? ORDER BY k.user_id"
            ),
            (name, name, edit.owner, edit.plugin.to_string()),
        )
        .await?;
    let mut users = Vec::new();
    let mut ids = Vec::new();
    let last_id = rows
        .first()
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?
        .0;
    for (_, user, alias) in rows {
        users.extend(user);
        ids.extend(alias);
    }
    edit.aliases = Some(AliasSnapshot {
        last_id,
        ids_json: serde_json::to_string(&ids).expect("integer IDs serialize"),
    });
    Ok(users)
}

async fn recipients<T: brz_mysql::FromMysqlRow + Send>(
    tx: &mut MysqlTransactionService,
    edit: &Edit<'_>,
    name: &str,
    broad: bool,
    select: &str,
    order: &str,
) -> MysqlResult<Vec<T>> {
    let (owner, plugin) = (edit.owner, edit.plugin);
    let filter = format!(
        "WHERE kind='InstalledPlugin' AND namespace='default' AND is_active=true \
        AND user_id<>? AND {INSTALLED_PLUGIN_ID}=?"
    );
    let id = plugin.to_string();
    if let Some(aliases) = &edit.aliases {
        // Always check the canonical name, even for an install that allocated its
        // ID before discovery but committed later. Re-read alias state by primary key.
        let id = id.as_str();
        let sql = format!(
            "{select} FROM kinds {filter} AND name=? UNION ALL \
             {select} FROM JSON_TABLE(?, '$[*]' COLUMNS(alias_id BIGINT PATH '$')) previous \
             STRAIGHT_JOIN kinds ON kinds.id=previous.alias_id {filter} AND name<>? UNION ALL \
             {select} FROM kinds FORCE INDEX (PRIMARY) {filter} AND name<>? AND id>? ORDER BY {order}"
        );
        let ids = aliases.ids_json.as_str();
        let last = aliases.last_id;
        let args = (owner, id, name, ids, owner, id, name, owner, id, name, last);
        return tx.fetch_all(sql, args).await;
    }
    if broad {
        return tx
            .fetch_all(
                format!("{select} FROM kinds {filter} ORDER BY {order}"),
                (owner, id),
            )
            .await;
    }
    // Drive alias lookups from previous direct grants, excluding canonical names.
    tx.fetch_all(
        format!("{select} FROM kinds {filter} AND name=? UNION ALL \
                 {select} FROM (SELECT DISTINCT CAST(entity_id AS SIGNED) AS account_id \
                 FROM resource_members WHERE resource_type IN ('Plugin','PLUGIN') AND resource_id=? \
                 AND entity_type='user' AND status IN ('approved','APPROVED')) AS prior \
                 STRAIGHT_JOIN kinds ON kinds.user_id=prior.account_id \
                 {filter} AND name<>? ORDER BY {order}"),
        (owner, id.as_str(), name, plugin, owner, id.as_str(), name),
    ).await
}

pub(super) async fn stage<'a>(
    tx: &mut MysqlTransactionService,
    app: &'a PluginState,
    held: &mut Vec<Lease<'a>>,
    plugin: i64,
    rows: &[Recipient],
) -> MysqlResult<Vec<(i64, i64)>> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    // Old aliases can predate account sync. Take the normal initialization
    // lease only for those accounts, alongside their installation leases.
    let mut users = rows.iter().map(|r| r.0).collect::<Vec<_>>();
    users.dedup();
    let (filter, args) = id_in_clause("user_id", &users);
    let existing: Vec<(i64,)> = tx
        .fetch_all(
            format!(
                "SELECT user_id FROM kinds WHERE {filter} AND kind='PluginSyncState' \
         AND namespace='plugin-sync' AND name='account' AND is_active=true"
            ),
            args,
        )
        .await?;
    let mut missing: HashSet<_> = users.iter().copied().collect();
    for (user,) in existing {
        if !missing.remove(&user) {
            return Err(coordination_error("plugin_write_conflict"));
        }
    }
    let deadline = Instant::now() + OPERATION_BUDGET;
    for group in rows.chunk_by(|a, b| a.0 == b.0) {
        let mut names: Vec<_> = group.iter().map(|row| row.2.clone()).collect();
        if missing.contains(&group[0].0) {
            names.push("@sync-init".to_owned());
        }
        held.push(
            PluginWriteLease::acquire_names_until(
                app.redis.as_ref(),
                group[0].0,
                names,
                ACQUIRE_WAIT,
                deadline,
            )
            .await?,
        );
    }
    verify(held).await?;
    if !missing.is_empty() {
        initialize_missing_accounts(tx, rows, &missing).await?;
    }
    let ids = rows.iter().map(|r| r.1).collect::<Vec<_>>();
    deactivate(tx, rows, plugin, &ids).await?;
    stage_removals(tx, rows, &users, &ids).await?;
    Ok(rows.iter().map(|(user, id, ..)| (*user, *id)).collect())
}

async fn initialize_missing_accounts(
    tx: &mut MysqlTransactionService,
    rows: &[Recipient],
    missing: &HashSet<i64>,
) -> MysqlResult<()> {
    // Recheck under the leases. The regular revision update below must
    // still affect exactly one state row per revoked account.
    let ids = rows
        .iter()
        .filter(|r| missing.contains(&r.0))
        .map(|r| r.1)
        .collect::<Vec<_>>();
    let (filter, mut args) = id_in_clause("k.id", &ids);
    let doc = crate::plugins_installed::plugin_sync_protocol::PluginSyncState::default_document();
    args.insert(0, Str(doc.to_string()));
    tx.execute(format!("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) \
            SELECT DISTINCT k.user_id,'PluginSyncState','plugin-sync','account',?,1,NOW(),NOW() FROM kinds k \
            WHERE {filter} AND NOT EXISTS (SELECT 1 FROM kinds s WHERE s.user_id=k.user_id AND s.kind='PluginSyncState' \
            AND s.namespace='plugin-sync' AND s.name='account' AND s.is_active=true)"),args).await?;
    Ok(())
}

pub(super) async fn verify(leases: &[Lease<'_>]) -> MysqlResult<()> {
    for chunk in leases.chunks(8) {
        futures_util::future::try_join_all(chunk.iter().map(PluginWriteLease::verify_owned))
            .await?;
    }
    Ok(())
}

// Recompute local grants on every pass, including after acquiring the catalog lock.
pub(super) async fn candidates(
    tx: &mut MysqlTransactionService,
    edit: &mut Edit<'_>,
    name: &str,
    access: &grants::Access,
    broad: bool,
    preflight: bool,
) -> MysqlResult<(Vec<Recipient>, Vec<i64>)> {
    const SELECT: &str = "SELECT user_id,id,name,JSON_OBJECT('spec',JSON_OBJECT( \
        'revision',CAST(COALESCE(JSON_EXTRACT(json,'$.spec.revision'),'0') AS JSON)))";
    let direct: HashSet<_> = access.ids("user").collect();
    let mut rows = Vec::new();
    let mut users: Vec<i64> = if preflight && broad {
        discover_aliases(tx, edit, name).await?
    } else if preflight {
        recipients(tx, edit, name, broad, "SELECT user_id", "user_id").await?
    } else {
        rows = recipients::<Recipient>(tx, edit, name, broad, SELECT, "user_id,name,id").await?;
        rows.retain(|r| !direct.contains(r.0.to_string().as_str()));
        if !access.has_namespaces() && access.ids("org_department").next().is_none() {
            return Ok((rows, Vec::new()));
        }
        rows.iter().map(|r| r.0).collect()
    };
    users.dedup();
    if preflight {
        users.retain(|u| !direct.contains(u.to_string().as_str()));
    }
    if access.has_namespaces() {
        let retained = group_members(tx, &users, access).await?;
        rows.retain(|r| !retained.contains(&r.0));
        users.retain(|u| !retained.contains(u));
    }
    Ok((rows, users))
}

async fn group_members(
    tx: &mut MysqlTransactionService,
    users: &[i64],
    access: &grants::Access,
) -> MysqlResult<HashSet<i64>> {
    let mut retained = HashSet::new();
    for batch in users.chunks(1000) {
        let placeholders = vec!["?"; batch.len()].join(",");
        let args = batch
            .iter()
            .map(|id| Str(id.to_string()))
            .collect::<Vec<_>>();
        let memberships:Vec<(String,String)> = tx.fetch_all(format!(
                "SELECT m.entity_id,n.name FROM resource_members m JOIN namespace n ON n.id=m.resource_id \
                 WHERE m.entity_type='user' AND m.entity_id IN ({placeholders}) \
                 AND m.resource_type IN ('Namespace','NAMESPACE') AND m.status IN ('approved','APPROVED') \
                 AND n.is_active=true"), args).await?;
        for (id, path) in memberships {
            if access.includes_namespace(&path)
                && let Ok(user) = id.parse::<i64>()
            {
                retained.insert(user);
            }
        }
    }
    Ok(retained)
}

// The same identity and both revision fences as an individual account uninstall.
// A concurrent edit fails the entire access mutation, including its grant changes.
async fn deactivate(
    tx: &mut MysqlTransactionService,
    rows: &[Recipient],
    plugin: i64,
    ids: &[i64],
) -> MysqlResult<()> {
    // A device receipt can advance writeRevision while we wait for leases.
    // Keep the original business revision so a concurrent edit still aborts.
    let (filter, args) = id_in_clause("id", ids);
    let current: Vec<Recipient> = tx.fetch_all(format!(
        "SELECT user_id,id,name,JSON_OBJECT('spec',JSON_OBJECT( \
         'writeRevision',CAST(COALESCE(JSON_EXTRACT(json,'$.spec.writeRevision'),'0') AS JSON))) \
         FROM kinds WHERE kind='InstalledPlugin' AND namespace='default' AND is_active=true AND {filter}"
    ),args).await?;
    let writes: HashMap<_, _> = current
        .iter()
        .map(|(user, id, name, doc)| ((user, id, name), doc))
        .collect();
    let changes = vec![
        "SELECT ? AS id, ? AS owner_id, ? AS name, ? AS revision, ? AS write_revision";
        rows.len()
    ]
    .join(" UNION ALL ");
    let mut args = Vec::with_capacity(rows.len() * 5 + 1);
    for (user, id, name, doc) in rows {
        let latest = writes
            .get(&(user, id, name))
            .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
        args.extend([
            Int(*id),
            Int(*user),
            Str(name.clone()),
            Int(business_revision(doc)?),
            Int(installation_write_revision(latest)?),
        ]);
    }
    args.push(Str(plugin.to_string()));
    let changed=tx.execute(format!(
        "UPDATE kinds k JOIN ({changes}) c ON k.id=c.id SET k.is_active=false, k.updated_at=NOW(), \
         k.json=JSON_SET(k.json,'$.spec.enabled',CAST('false' AS JSON),'$.spec.installState','uninstalled', \
         '$.spec.revision',c.revision+1,'$.spec.writeRevision',c.write_revision+1) \
         WHERE k.kind='InstalledPlugin' AND k.namespace='default' AND k.user_id=c.owner_id \
         AND k.name=c.name AND k.is_active=true AND {INSTALLED_PLUGIN_ID}=? \
         AND COALESCE(JSON_EXTRACT(k.json,'$.spec.revision'),0)=c.revision \
         AND COALESCE(JSON_EXTRACT(k.json,'$.spec.writeRevision'),0)=c.write_revision"),args).await?;
    if changed.rows_affected != rows.len() as u64 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

async fn stage_removals(
    tx: &mut MysqlTransactionService,
    rows: &[Recipient],
    users: &[i64],
    ids: &[i64],
) -> MysqlResult<()> {
    let (filter, args) = id_in_clause("d.installed_kind_id", ids);
    tx.execute(format!(
        "UPDATE plugin_device_installations d JOIN kinds k ON k.id=d.installed_kind_id AND k.user_id=d.user_id \
         SET d.state='uninstalling',d.error_code='',d.error_message='',d.updated_at=NOW() \
         WHERE k.kind='InstalledPlugin' AND k.namespace='default' AND k.is_active=false AND {filter}"),args).await?;
    missing_devices(tx, rows, users, ids).await?;
    let (filter, args) = id_in_clause("user_id", users);
    let advance = crate::plugins_installed::periodic_policy::ADVANCE_DESIRED;
    let changed = tx.execute(format!(
        "UPDATE kinds SET json=JSON_SET(json,{advance},'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1),updated_at=NOW() \
         WHERE kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true AND {filter}"),args).await?;
    // Each installed account must invalidate its desired-state snapshot exactly once.
    if changed.rows_affected != users.len() as u64 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

async fn missing_devices(
    tx: &mut MysqlTransactionService,
    rows: &[Recipient],
    users: &[i64],
    ids: &[i64],
) -> MysqlResult<()> {
    use crate::device_identity::{DeviceIdentitySnapshot, DeviceKindRow};
    let (filter, args) = id_in_clause("user_id", users);
    let devices:Vec<(i64,i64,String,Value)>=tx.fetch_all(format!(
        "SELECT user_id,id,name,json FROM kinds WHERE {filter} AND kind='Device' AND namespace='default' AND is_active=true"
    ),args).await?;
    if devices.is_empty() {
        return Ok(());
    }
    let mut grouped: HashMap<i64, Vec<DeviceKindRow>> = HashMap::new();
    for (user, id, name, json) in devices {
        grouped
            .entry(user)
            .or_default()
            .push(DeviceKindRow { id, name, json });
    }
    let targets = grouped
        .iter()
        .map(|(user, devices)| (*user, super::super::removal::destinations(devices, false)))
        .collect::<HashMap<_, _>>();
    let index = DeviceIdentitySnapshot::from_devices_by_user(grouped);
    let (filter, args) = id_in_clause("installed_kind_id", ids);
    let existing:Vec<(i64,i64,String)>=tx.fetch_all(format!(
        "SELECT user_id,installed_kind_id,device_id FROM plugin_device_installations WHERE {filter}"),args).await?;
    let mut seen = existing
        .into_iter()
        .map(|(user, id, device)| (user, id, index.resolve_persisted_shared(user, &device)))
        .collect::<HashSet<_>>();
    let mut args = Vec::new();
    for (user, id, ..) in rows {
        for device in targets.get(user).into_iter().flatten() {
            if seen.insert((*user, *id, device.clone())) {
                args.extend([Int(*id), Int(*user), Str(device.clone())]);
            }
        }
    }
    if args.is_empty() {
        return Ok(());
    }
    let values =
        vec!["(?,?,?,0,0,'uninstalling','','',0,'1970-01-01 00:00:00',NOW())"; args.len() / 3]
            .join(",");
    tx.execute(format!("INSERT INTO plugin_device_installations (installed_kind_id,user_id,device_id,desired_release_id,actual_release_id,state,error_code,error_message,attempt_count,last_sync_at,updated_at) VALUES {values}"),args).await?;
    Ok(())
}
