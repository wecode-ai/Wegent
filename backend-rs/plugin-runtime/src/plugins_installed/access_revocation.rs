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
use std::collections::HashSet;

pub(super) type Recipient = (i64, i64, String, Value);

const GRANTS: &str =
    "FROM resource_members WHERE resource_type IN ('Plugin','PLUGIN') AND resource_id=?";
// Today's group membership cannot identify former members with legacy aliases.
// Only canonical decimal account IDs can safely narrow the installation query.
const BROAD: &str = "(entity_type<>'user' OR entity_id NOT REGEXP '^[1-9][0-9]*$' \
                      OR CAST(entity_id AS UNSIGNED)>2147483647)";

type Grant = (i64, String, String, String, bool);
#[derive(PartialEq)]
pub(super) struct Audience {
    copy: bool,
    grants: Vec<Grant>,
}

pub(super) async fn lookup_scope(
    tx: &mut MysqlTransactionService,
    plugin: i64,
    copy: bool,
    snapshot: &mut Option<Audience>,
    expected: Option<&str>,
    preflight: bool,
) -> Result<bool, FastApiError> {
    if !preflight && snapshot.is_none() && expected.is_none() {
        let broad: Option<(i64,)> = tx
            .fetch_optional(format!("SELECT id {GRANTS} AND {BROAD} LIMIT 1"), (plugin,))
            .await
            .map_err(http_error)?;
        return Ok(broad.is_some());
    }
    // Comparing grant rows also detects a replacement when allow_copy is unchanged.
    let grants: Vec<Grant> = tx
        .fetch_all(
            format!("SELECT id,entity_type,entity_id,status,{BROAD} {GRANTS} ORDER BY id"),
            (plugin,),
        )
        .await
        .map_err(http_error)?;
    let broad = grants.iter().any(|grant| grant.4);
    let current = Audience { copy, grants };
    // The identical preflight snapshot already passed the client's precondition.
    if snapshot.as_ref() == Some(&current) {
        return Ok(broad);
    }
    if let Some(expected) = expected {
        let approved = current
            .grants
            .iter()
            .filter(|g| g.3.eq_ignore_ascii_case("approved"))
            .map(|g| (g.1.as_str(), g.2.as_str()));
        if grants::revision(plugin, copy, approved) != expected {
            return Err(FastApiError::json_body(
                StatusCode::CONFLICT,
                serde_json::json!({
                    "detail":{"code":"PLUGIN_ACCESS_CHANGED","message":"Sharing settings changed. Reopen the dialog to review them."}
                }),
            ));
        }
    }
    if snapshot.is_some() {
        return Err(http_error(coordination_error("plugin_write_conflict")));
    }
    if preflight {
        *snapshot = Some(current);
    }
    Ok(broad)
}

async fn recipients<T: brz_mysql::FromMysqlRow + Send>(
    tx: &mut MysqlTransactionService,
    owner: i64,
    plugin: i64,
    name: &str,
    broad: bool,
    select: &str,
    order: &str,
) -> MysqlResult<Vec<T>> {
    let filter = format!(
        "WHERE kind='InstalledPlugin' AND namespace='default' AND is_active=true \
        AND user_id<>? AND {INSTALLED_PLUGIN_ID}=?"
    );
    let id = plugin.to_string();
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
                 {select} FROM (SELECT DISTINCT CAST(entity_id AS SIGNED) AS account_id {GRANTS}) AS prior \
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
    let deadline = Instant::now() + OPERATION_BUDGET;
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
    deactivate(tx, rows, plugin).await?;
    stage_removals(tx, rows).await?;
    Ok(rows.iter().map(|(user, id, ..)| (*user, *id)).collect())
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
    owner: i64,
    plugin: i64,
    name: &str,
    access: &grants::Access,
    broad: bool,
    preflight: bool,
) -> MysqlResult<(Vec<Recipient>, Vec<i64>)> {
    const SELECT: &str = "SELECT user_id,id,name,JSON_OBJECT('spec',JSON_OBJECT( \
        'revision',CAST(COALESCE(JSON_EXTRACT(json,'$.spec.revision'),'0') AS JSON), \
        'writeRevision',CAST(COALESCE(JSON_EXTRACT(json,'$.spec.writeRevision'),'0') AS JSON)))";
    let direct: HashSet<_> = access.ids("user").collect();
    let mut rows = Vec::new();
    let mut users: Vec<i64> = if preflight {
        recipients(tx, owner, plugin, name, broad, "SELECT user_id", "user_id").await?
    } else {
        rows = recipients::<Recipient>(tx, owner, plugin, name, broad, SELECT, "user_id,name,id")
            .await?;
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
         AND k.name=c.name AND k.is_active=true AND {INSTALLED_PLUGIN_ID}=? \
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
