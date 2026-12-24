// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The catalog row excludes new installs until grants and device removals commit.
use super::*;
use crate::permissions::ResolutionPurpose;
use crate::plugins_installed::write_coordination::{
    ACQUIRE_WAIT, OPERATION_BUDGET, business_revision, installation_write_revision,
};
use brz_mysql::MysqlResult;
use futures_util::TryStreamExt;
use serde_json::Value;
use std::collections::HashSet;

type Recipient = (i64, i64, String, Value);

async fn recipients(
    tx: &mut MysqlTransactionService,
    owner: i64,
    plugin: i64,
    name: &str,
) -> MysqlResult<Vec<Recipient>> {
    const SELECT: &str = "SELECT user_id,id,name,JSON_OBJECT('spec',JSON_OBJECT( \
        'revision',CAST(COALESCE(JSON_EXTRACT(json,'$.spec.revision'),'0') AS JSON), \
        'writeRevision',CAST(COALESCE(JSON_EXTRACT(json,'$.spec.writeRevision'),'0') AS JSON)))";
    const FILTER: &str = "WHERE kind='InstalledPlugin' AND namespace='default' AND is_active=true \
        AND user_id<>? AND JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.pluginId'))=?";
    const GRANTS: &str =
        "FROM resource_members WHERE resource_type IN ('Plugin','PLUGIN') AND resource_id=?";
    // Read the old audience under the catalog lock, before replacing grants.
    // Today's group membership cannot identify former members with legacy aliases.
    // Only narrow by canonical decimal IDs for kinds.user_id (INT). MySQL
    // casts malformed strings to a numeric prefix instead of rejecting them.
    let needs_full_lookup: Option<(i64,)> = tx
        .fetch_optional(
            format!(
                "SELECT id {GRANTS} AND (entity_type<>'user' OR entity_id NOT REGEXP '^[1-9][0-9]*$' \
                 OR CAST(entity_id AS UNSIGNED)>?) LIMIT 1"
            ),
            (plugin, i64::from(i32::MAX)),
        )
        .await?;
    let id = plugin.to_string();
    if needs_full_lookup.is_some() {
        return tx
            .fetch_all(
                format!("{SELECT} FROM kinds {FILTER} ORDER BY user_id,name,id"),
                (owner, id),
            )
            .await;
    }
    // Only direct grants remain. Drive the alias lookup from those accounts
    // even with large audiences, excluding canonical names already selected.
    tx.fetch_all(
        format!("{SELECT} FROM kinds {FILTER} AND name=? UNION ALL \
                 {SELECT} FROM (SELECT DISTINCT CAST(entity_id AS SIGNED) AS account_id {GRANTS}) AS prior \
                 STRAIGHT_JOIN kinds ON kinds.user_id=prior.account_id \
                 {FILTER} AND name<>? ORDER BY user_id,name,id"),
        (owner, id.as_str(), name, plugin, owner, id.as_str(), name),
    ).await
}

pub(super) async fn stage<'a>(
    tx: &mut MysqlTransactionService,
    app: &'a PluginState,
    held: &mut Vec<Lease<'a>>,
    owner: i64,
    plugin: i64,
    name: &str,
    access: &grants::Access,
) -> MysqlResult<Vec<(i64, i64)>> {
    let deadline = tokio::time::Instant::now() + OPERATION_BUDGET;
    let mut rows = recipients(tx, owner, plugin, name).await?;
    tokio::time::timeout_at(deadline, retain_revoked(tx, app, access, &mut rows))
        .await
        .map_err(|_| coordination_error("plugin_write_busy"))??;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    for group in rows.chunk_by(|a, b| a.0 == b.0) {
        let names = group.iter().map(|row| row.2.clone()).collect();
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
    deactivate(tx, &rows, plugin).await?;
    stage_removals(tx, &rows).await?;
    Ok(rows.into_iter().map(|(user, id, ..)| (user, id)).collect())
}

pub(super) async fn verify(leases: &[Lease<'_>]) -> MysqlResult<()> {
    for chunk in leases.chunks(8) {
        futures_util::future::try_join_all(chunk.iter().map(PluginWriteLease::verify_owned))
            .await?;
    }
    Ok(())
}

// Resolve only installed accounts. An explicit grant, an approved membership in a
// granted group or its descendants, or a registered external grant keeps the install.
async fn retain_revoked(
    tx: &mut MysqlTransactionService,
    app: &PluginState,
    access: &grants::Access,
    rows: &mut Vec<Recipient>,
) -> MysqlResult<()> {
    let direct: HashSet<_> = access.ids("user").collect();
    rows.retain(|(user, ..)| !direct.contains(user.to_string().as_str()));
    if rows.is_empty() {
        return Ok(());
    }
    let departments: Vec<String> = access.ids("org_department").map(str::to_owned).collect();
    if !access.has_namespaces() && departments.is_empty() {
        return Ok(());
    }
    let mut users: Vec<_> = rows.iter().map(|r| r.0).collect();
    users.dedup();
    let mut retained = HashSet::new();
    if access.has_namespaces() {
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
    }
    if !departments.is_empty() {
        users.retain(|user| !retained.contains(user));
        let departments = &departments;
        let matched: Vec<_> = stream::iter(users)
            .map(|user| async move {
                let ids = app
                    .entity_resolvers
                    .match_bindings(
                        app.redis.as_ref(),
                        user,
                        "org_department",
                        departments,
                        ResolutionPurpose::ResourceAccess,
                    )
                    .await?;
                Ok::<_, brz_mysql::MysqlError>((!ids.is_empty()).then_some(user))
            })
            .buffer_unordered(8)
            .try_collect()
            .await?;
        retained.extend(matched.into_iter().flatten());
    }
    rows.retain(|(user, ..)| !retained.contains(user));
    Ok(())
}

// The same identity and both revision fences as an individual account uninstall.
// A concurrent edit fails the entire access mutation, including its grant changes.
async fn deactivate(
    tx: &mut MysqlTransactionService,
    rows: &[Recipient],
    plugin: i64,
) -> MysqlResult<()> {
    let changes = vec![
        "SELECT ? AS id, ? AS owner_id, ? AS name, ? AS revision, ? AS write_revision";
        rows.len()
    ]
    .join(" UNION ALL ");
    let mut args = Vec::with_capacity(rows.len() * 5 + 1);
    for (user, id, name, doc) in rows {
        args.extend([
            Int(*id),
            Int(*user),
            Str(name.clone()),
            Int(business_revision(doc)?),
            Int(installation_write_revision(doc)?),
        ]);
    }
    args.push(Str(plugin.to_string()));
    let changed=tx.execute(format!(
        "UPDATE kinds k JOIN ({changes}) c ON k.id=c.id SET k.is_active=false, k.updated_at=NOW(), \
         k.json=JSON_SET(k.json,'$.spec.enabled',CAST('false' AS JSON),'$.spec.installState','uninstalled', \
         '$.spec.revision',c.revision+1,'$.spec.writeRevision',c.write_revision+1) \
         WHERE k.kind='InstalledPlugin' AND k.namespace='default' AND k.user_id=c.owner_id \
         AND k.name=c.name AND k.is_active=true AND JSON_UNQUOTE(JSON_EXTRACT(k.json,'$.spec.pluginId'))=? \
         AND COALESCE(JSON_EXTRACT(k.json,'$.spec.revision'),0)=c.revision \
         AND COALESCE(JSON_EXTRACT(k.json,'$.spec.writeRevision'),0)=c.write_revision"),args).await?;
    if changed.rows_affected != rows.len() as u64 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

async fn stage_removals(tx: &mut MysqlTransactionService, rows: &[Recipient]) -> MysqlResult<()> {
    let ids = rows.iter().map(|r| r.1).collect::<Vec<_>>();
    let (filter, args) = id_in_clause("d.installed_kind_id", &ids);
    tx.execute(format!(
        "UPDATE plugin_device_installations d JOIN kinds k ON k.id=d.installed_kind_id AND k.user_id=d.user_id \
         SET d.state='uninstalling',d.error_code='',d.error_message='',d.updated_at=NOW() \
         WHERE k.kind='InstalledPlugin' AND k.namespace='default' AND k.is_active=false AND {filter}"),args).await?;
    let mut users = rows.iter().map(|r| r.0).collect::<Vec<_>>();
    users.dedup();
    missing_devices(tx, rows, &users, &ids).await?;
    let (filter, args) = id_in_clause("user_id", &users);
    let changed = tx.execute(format!(
        "UPDATE kinds SET json=JSON_SET(json,'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1),updated_at=NOW() \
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
    use std::collections::{HashMap, HashSet};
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
