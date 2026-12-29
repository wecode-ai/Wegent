// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Personal listing deletion uses the same account leases as grant revocation.
use super::{
    Lease,
    revocation::{self, Recipient},
};
use crate::{
    PluginState,
    auth::SessionUser,
    device_identity::DeviceKindRow,
    devices::{cache_manager_mget, online_key},
    http_compat::{FastApiError, validation},
    json_compat::python_json_value,
    plugins_installed::{
        marketplace_broadcast,
        write_coordination::{complete_plugin_write, http_error},
    },
    sql_support::id_in_clause,
};
use brz_http_server::StatusCode;
use brz_mysql::{
    FromMysqlRow, MysqlIsolationLevel, MysqlTransaction, MysqlTransactionOptions,
    MysqlTransactionService,
};
use chrono::NaiveDateTime;
use futures_util::{StreamExt, stream};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Impact {
    plugin_id: i64,
    affected_user_count: usize,
    installed_device_count: usize,
    shared_target_count: usize,
    impact_revision: String,
}

struct Request {
    revision: String,
    revoke: bool,
}

fn parse(plugin: &str, body: &[u8]) -> Result<(i64, Request), FastApiError> {
    use validation::{Rule, defaulted, required};
    let fields = [
        required("impactRevision", Rule::Nonempty),
        defaulted("revokeAndDelete", Rule::Boolean),
    ];
    let (id, input) = validation::path_id_and_body("plugin_id", plugin, Some((body, &fields)))?;
    let revision = input["impactRevision"]
        .as_str()
        .ok_or_else(FastApiError::unhandled)?
        .to_owned();
    Ok((
        id,
        Request {
            revision,
            revoke: input["revokeAndDelete"] == true,
        },
    ))
}

fn conflict(message: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, message)
}

#[derive(FromMysqlRow)]
struct Listing {
    status: String,
    visibility: String,
    updated_at: NaiveDateTime,
}

async fn owned(
    tx: &mut MysqlTransactionService,
    owner: i64,
    plugin: i64,
    deleting: bool,
) -> Result<Listing, FastApiError> {
    let lock = if deleting { " FOR UPDATE" } else { "" };
    let row: Listing = tx
        .fetch_optional(
            format!(
                "SELECT status,visibility,updated_at FROM plugins \
         WHERE id=? AND owner_user_id=?{lock}"
            ),
            (plugin, owner),
        )
        .await
        .map_err(http_error)?
        .ok_or_else(|| FastApiError::not_found("Owned plugin not found"))?;
    if row.status != "published" || row.visibility != "personal" {
        return Err(conflict("Plugin is not shareable"));
    }
    if deleting {
        let active: Option<(i64,)> = tx
            .fetch_optional(
                "SELECT id FROM plugin_publication_requests WHERE source_plugin_id=? \
             AND aggregate_status NOT IN ('published','withdrawn','closed') LIMIT 1",
                (plugin,),
            )
            .await
            .map_err(http_error)?;
        if active.is_some() {
            return Err(conflict(
                "Withdraw the active enterprise publication request first",
            ));
        }
    }
    Ok(row)
}

type Device = (i64, i64, String, String);
type Grant = (i64, String, String, String);

async fn snapshot(
    tx: &mut MysqlTransactionService,
    owner: i64,
    plugin: i64,
    deleting: bool,
) -> Result<(Impact, Vec<Recipient>), FastApiError> {
    let listing = owned(tx, owner, plugin, deleting).await?;
    // The Legacy identity is the numeric pluginId. A restored or renamed
    // installation can have an arbitrary Kind name, even within one catalog.
    let rows: Vec<Recipient> = tx
        .fetch_all(
            "SELECT user_id,id,name,JSON_OBJECT('spec',JSON_OBJECT(\
         'revision',CAST(COALESCE(JSON_EXTRACT(json,'$.spec.revision'),'0') AS JSON))) \
         FROM kinds WHERE kind='InstalledPlugin' AND namespace='default' AND is_active=true \
         AND JSON_EXTRACT(json,'$.spec.pluginId')=CAST(? AS JSON) ORDER BY user_id,id",
            (plugin.to_string(),),
        )
        .await
        .map_err(http_error)?;
    let mut devices = Vec::<Device>::new();
    for batch in rows.chunks(revocation::BATCH_SIZE) {
        let ids = batch.iter().map(|r| r.1).collect::<Vec<_>>();
        let (filter, args) = id_in_clause("installed_kind_id", &ids);
        let chunk: Vec<Device> = tx
            .fetch_all(
                format!(
                    "SELECT id,installed_kind_id,device_id,state FROM plugin_device_installations \
             WHERE {filter}"
                ),
                args,
            )
            .await
            .map_err(http_error)?;
        devices.extend(chunk);
    }
    devices.sort_unstable_by_key(|r| r.0);
    let grants = tx.fetch_all(
        "SELECT id,entity_type,entity_id,status FROM resource_members WHERE resource_id=? \
         AND resource_type IN ('Plugin','PLUGIN') AND status IN ('approved','APPROVED') ORDER BY id",
        (plugin,),
    ).await.map_err(http_error)?;
    Ok((
        impact(owner, plugin, listing.updated_at, &rows, devices, grants),
        rows,
    ))
}

// Queries return the Python tuple order. Keep keys in lexical order for
// json.dumps(sort_keys=True), including ASCII escaping and separator spaces.
fn impact(
    owner: i64,
    plugin: i64,
    updated: NaiveDateTime,
    rows: &[Recipient],
    devices: Vec<Device>,
    grants: Vec<Grant>,
) -> Impact {
    let updated = updated
        .format(if updated.and_utc().timestamp_subsec_micros() == 0 {
            "%Y-%m-%dT%H:%M:%S"
        } else {
            "%Y-%m-%dT%H:%M:%S%.6f"
        })
        .to_string();
    let installations = rows.iter().map(|r| (r.0, r.1)).collect::<Vec<_>>();
    let payload = python_json_value(&json!({
        "devices":devices, "grants":grants, "installations":installations, "pluginUpdatedAt":updated,
    }));
    Impact {
        plugin_id: plugin,
        affected_user_count: rows
            .chunk_by(|a, b| a.0 == b.0)
            .filter(|group| group[0].0 != owner)
            .count(),
        installed_device_count: devices.len(),
        shared_target_count: grants.len(),
        impact_revision: format!("{:x}", Sha256::digest(payload.as_bytes())),
    }
}

impl Impact {
    fn confirm(&self, request: &Request) -> Result<(), FastApiError> {
        if request.revision != self.impact_revision {
            return Err(conflict(
                "Plugin usage changed; review the deletion impact again",
            ));
        }
        if (self.affected_user_count > 0 || self.shared_target_count > 0) && !request.revoke {
            return Err(conflict("Plugin is shared or installed by other users"));
        }
        Ok(())
    }
}

#[brz_http_server::get("/api/plugins/marketplace/:plugin_id/delete-impact")]
async fn get_marketplace_plugin_delete_impact(
    #[inject(state)] state: &PluginState,
    #[auth] user: SessionUser,
    plugin_id: &str,
) -> Result<Impact, FastApiError> {
    let (plugin, _) = validation::path_id_and_body("plugin_id", plugin_id, None)?;
    let owner = i64::from(user.id);
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let (result, _) = snapshot(tx, owner, plugin, false).await?;
            Ok(Completion::Commit(result))
        },
        FastApiError::unhandled,
    )
    .await
}

async fn remove<'a>(
    app: &'a PluginState,
    held: &mut Vec<Lease<'a>>,
    owner: i64,
    plugin: i64,
    request: &Request,
) -> Result<Vec<(i64, i64)>, FastApiError> {
    // The installation lease may be held by a receipt that advances
    // writeRevision after the impact snapshot but before deactivation.
    transaction_outcome::run_with_options(
        &app.mysql,
        MysqlTransactionOptions::default().with_isolation_level(MysqlIsolationLevel::ReadCommitted),
        async |tx| {
            let (impact, rows) = snapshot(tx, owner, plugin, true).await?;
            impact.confirm(request)?;
            let revoked = revocation::stage(
                tx, app, held, plugin, &rows, revocation::Cause::ListingDeletion,
            ).await.map_err(http_error)?;
            tx.execute(
                "DELETE FROM resource_members WHERE resource_id=? \
                 AND resource_type IN ('Plugin','PLUGIN')",
                (plugin,),
            ).await.map_err(http_error)?;
            tx.execute(
                "UPDATE plugins SET status='deleted',allow_copy=false,featured_rank=0,updated_at=NOW(6) \
                 WHERE id=? AND owner_user_id=?",
                (plugin,owner),
            ).await.map_err(http_error)?;
            revocation::verify(held).await.map_err(http_error)?;
            Ok(Completion::Commit(revoked))
        },
        FastApiError::unhandled,
    ).await
}

#[brz_http_server::delete("/api/plugins/marketplace/:plugin_id")]
async fn delete_marketplace_plugin(
    #[inject(state)] state: &PluginState,
    #[auth] user: SessionUser,
    plugin_id: &str,
    body: &[u8],
) -> Result<Value, FastApiError> {
    let (plugin, request) = parse(plugin_id, body)?;
    let owner = i64::from(user.id);
    let app = state.clone();
    let count = complete_plugin_write(&state.write_tracker, async move {
        Ok(delete(&app, owner, plugin, &request).await)
    })
    .await
    .map_err(http_error)??;
    Ok(json!({"pendingDeviceCount":count}))
}

async fn delete(
    app: &PluginState,
    owner: i64,
    plugin: i64,
    request: &Request,
) -> Result<i64, FastApiError> {
    let mut held = Vec::new();
    let result = remove(app, &mut held, owner, plugin, request).await;
    // Device cleanup is best effort after the catalog commit. Do not invent
    // device rows for installations that were never materialized.
    let ids = result.iter().flatten().map(|r| r.1).collect::<Vec<_>>();
    if !ids.is_empty()
        && let Err(error) = app
            .mysql
            .with_transaction(async |tx| {
                revocation::verify(&held).await?;
                for batch in ids.chunks(revocation::BATCH_SIZE) {
                    revocation::mark_uninstalling(tx, batch).await?;
                }
                Ok(())
            })
            .await
    {
        tracing::warn!(%error, plugin, "failed to mark deleted plugin devices");
    }
    stream::iter(held)
        .for_each_concurrent(8, |lease| lease.release())
        .await;
    let rows = result?;
    if rows.is_empty() {
        return Ok(0);
    }
    for batch in rows.chunks(revocation::BATCH_SIZE) {
        if let Err(error) = sync_devices(app, batch).await {
            tracing::warn!(%error, plugin, "deleted plugin uninstall sync failed");
        }
    }
    pending_devices(app, &ids).await
}

async fn pending_devices(app: &PluginState, ids: &[i64]) -> Result<i64, FastApiError> {
    // An acknowledgement can delete device rows. Count on the writer after
    // all deliveries, without holding a database connection across RPCs.
    app.mysql
        .with_transaction(async |tx| {
            let mut total = 0;
            for batch in ids.chunks(revocation::BATCH_SIZE) {
                let (filter, args) = id_in_clause("installed_kind_id", batch);
                let count: i64 = tx
                    .fetch_one(
                        format!("SELECT COUNT(*) FROM plugin_device_installations WHERE {filter}"),
                        args,
                    )
                    .await?;
                total += count;
            }
            Ok(total)
        })
        .await
        .map_err(http_error)
}

/// Batch discovery and presence before RPC. Each delivery revalidates the
/// pinned record by primary key, never by rescanning the account's devices.
async fn target_devices(
    app: &PluginState,
    users: &[i64],
) -> brz_mysql::MysqlResult<std::collections::HashMap<i64, Vec<DeviceKindRow>>> {
    let (filter, args) = id_in_clause("user_id", users);
    use std::collections::HashMap;
    let devices: Vec<(i64, i64, String, Value)> = app
        .mysql
        .fetch_all(
            format!(
                "SELECT user_id,id,name,json FROM kinds WHERE {filter} AND kind='Device' \
         AND namespace='default' AND is_active=true"
            ),
            args,
        )
        .await?;
    let mut grouped = HashMap::<_, Vec<DeviceKindRow>>::new();
    for (user, id, name, json) in devices {
        grouped
            .entry(user)
            .or_default()
            .push(DeviceKindRow { id, name, json });
    }
    Ok(grouped)
}

async fn sync_devices(app: &PluginState, rows: &[(i64, i64)]) -> brz_mysql::MysqlResult<()> {
    let mut users = rows.iter().map(|r| r.0).collect::<Vec<_>>();
    users.dedup();
    let mut grouped = target_devices(app, &users).await?;
    let mut targets = vec![];
    for group in rows.chunk_by(|a, b| a.0 == b.0) {
        let user = group[0].0;
        if let Some(records) = grouped.remove(&user) {
            for binding in marketplace_broadcast::routes::batch_bindings(user, &records) {
                targets.push((user, group, binding));
            }
        }
    }
    for batch in targets.chunks(revocation::BATCH_SIZE) {
        let keys = batch
            .iter()
            .map(|(user, _, binding)| {
                online_key(*user, &binding.runtime_identity().runtime_device_id)
            })
            .collect();
        let online = cache_manager_mget::<serde::de::IgnoredAny>(app.redis.as_ref(), keys).await;
        let ready = batch
            .iter()
            .zip(online)
            .filter_map(|(row, value)| value.map(|_| row));
        stream::iter(ready)
            .for_each_concurrent(8, |(user, group, binding)| async move {
                for &(_, id) in *group {
                    if marketplace_broadcast::deliver_bound(app, *user, id, binding)
                        .await
                        .is_err()
                    {
                        tracing::warn!(user, id, "deleted plugin removal deferred to heartbeat");
                    }
                }
            })
            .await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_impact_revision_and_confirmation() {
        let rows =
            [(7, 4), (9, 10), (9, 12)].map(|(user, id)| (user, id, String::new(), Value::Null));
        let preview = impact(
            7,
            30,
            "2026-12-29T13:45:02.230000".parse().unwrap(),
            &rows,
            vec![(1, 10, "手机".into(), "installed".into())],
            vec![(2, "user".into(), "9".into(), "APPROVED".into())],
        );
        assert_eq!(preview.affected_user_count, 1);
        // Legacy json.dumps(sort_keys=True) with a non-ASCII device ID and microseconds.
        assert_eq!(
            preview.impact_revision,
            "9a3c59bbfd4045ff87aabbdf512f89616ff1b7bedbc762db6b4a9263d1270e0f"
        );
        let (_, mut request) = parse(
            "30",
            br#"{"impactRevision":"stale","revokeAndDelete":"yes"}"#,
        )
        .unwrap();
        assert!(request.revoke);
        assert_eq!(
            preview.confirm(&request).unwrap_err().status(),
            StatusCode::CONFLICT
        );
        request.revision = preview.impact_revision.clone();
        preview.confirm(&request).unwrap();
        assert!(parse("30", br#"{"impactRevision":""}"#).is_err());
    }

    #[tokio::test]
    #[ignore = "uses the disposable MySQL and Redis batch_mysql_tests fixtures"]
    async fn batch_mysql_tests_delete_personal_listing() {
        use crate::plugins_installed::test_support::{
            fixture_plugin_state, fixture_redis, with_database,
        };
        let redis = fixture_redis().await;
        with_database(move |mysql| async move {
            let app = fixture_plugin_state(&mysql, &redis);
            seed_delete(&mysql).await;
            check_delete(&app).await;
            delete_after_concurrent_receipt(&app).await;
        })
        .await;
    }

    async fn seed_delete(mysql: &brz_mysql::MysqlService) {
        for sql in [
            "CREATE TABLE plugin_publication_requests (id BIGINT PRIMARY KEY, source_plugin_id BIGINT, aggregate_status VARCHAR(32))",
            "INSERT INTO plugins (id,name,slug,visibility,status,owner_user_id,allow_copy,featured_rank) VALUES (30,'example','example','personal','published',7,true,2)",
            "INSERT INTO kinds (id,user_id,name,kind,namespace,json,is_active) VALUES \
             (4,7,'example','InstalledPlugin','default',JSON_OBJECT('spec',JSON_OBJECT('pluginId',30)),true), \
             (10,9,'renamed','InstalledPlugin','default',JSON_OBJECT('spec',JSON_OBJECT('pluginId',30)),true), \
             (11,9,'example','InstalledPlugin','default',JSON_OBJECT('spec',JSON_OBJECT('pluginId',31)),true), \
             (12,9,'offline','Device','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','local')),true)",
            "INSERT INTO resource_members (id,resource_type,resource_id,status,entity_type,entity_id) VALUES (2,'PLUGIN',30,'APPROVED','user','9'),(3,'Plugin',30,'pending','user','8')",
            "INSERT INTO plugin_device_installations (id,installed_kind_id,user_id,device_id,desired_release_id,actual_release_id,state) VALUES (1,10,9,'offline',1,1,'installed')",
        ] {
            mysql.execute(sql, ()).await.unwrap();
        }
    }

    async fn check_delete(app: &PluginState) {
        let mysql = &app.mysql;
        let preview = transaction_outcome::run(
            mysql,
            async |tx| {
                let (preview, _) = snapshot(tx, 7, 30, false).await?;
                Ok(Completion::Commit(preview))
            },
            FastApiError::unhandled,
        )
        .await
        .unwrap();
        assert_eq!(
            (
                preview.affected_user_count,
                preview.shared_target_count,
                preview.installed_device_count
            ),
            (1, 1, 1)
        );
        let mut request = Request {
            revision: preview.impact_revision,
            revoke: false,
        };
        assert_eq!(
            delete(app, 9, 30, &request).await.unwrap_err().status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            delete(app, 7, 30, &request)
                .await
                .unwrap_err()
                .detail_message(),
            Some("Plugin is shared or installed by other users")
        );
        request.revoke = true;
        mysql
            .execute(
                "INSERT INTO plugin_publication_requests VALUES (1,30,'publishing')",
                (),
            )
            .await
            .unwrap();
        assert_eq!(
            delete(app, 7, 30, &request)
                .await
                .unwrap_err()
                .detail_message(),
            Some("Withdraw the active enterprise publication request first")
        );
        mysql
            .execute(
                "UPDATE plugin_publication_requests SET aggregate_status='withdrawn'",
                (),
            )
            .await
            .unwrap();
        assert_eq!(delete(app, 7, 30, &request).await.unwrap(), 1);
        verify_deleted(mysql).await;
        let observed = crate::plugins_installed::test_support::ObservedMysql::new(mysql.clone());
        let delta = crate::plugins_installed::desired_capabilities::build_delta(
            &mut &observed,
            9,
            "offline",
            10,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(delta["plugins"], json!([]));
        assert_eq!(delta["removed_plugins"][0]["installed_plugin_id"], 10);
        assert_eq!(
            observed.take_reads().len(),
            2,
            "only the active and tombstone projections"
        );
    }

    async fn delete_after_concurrent_receipt(app: &PluginState) {
        use crate::plugins_installed::plugin_sync_protocol::PluginSyncState;
        let mysql = &app.mysql;
        mysql.execute(
            "INSERT INTO plugins (id,visibility,status,owner_user_id) VALUES (32,'personal','published',7)",
            (),
        ).await.unwrap();
        mysql.execute(
            "INSERT INTO kinds (id,user_id,name,kind,namespace,json,is_active) VALUES \
             (50,37,'receipt','InstalledPlugin','default',JSON_OBJECT('spec',JSON_OBJECT('pluginId',32)),true), \
             (51,37,'account','PluginSyncState','plugin-sync',?,true)",
            (PluginSyncState::default_document().to_string(),),
        ).await.unwrap();
        let revision = transaction_outcome::run(
            mysql,
            async |tx| {
                let (preview, _) = snapshot(tx, 7, 32, false).await?;
                Ok(Completion::Commit(preview.impact_revision))
            },
            FastApiError::unhandled,
        )
        .await
        .unwrap();
        let request = Request {
            revision,
            revoke: true,
        };
        let lease = Lease::acquire_names(app.redis.as_ref(), 37, vec!["receipt".into()])
            .await
            .unwrap();
        let receipt = async {
            wait_for_delete_snapshot(mysql).await;
            mysql
                .with_transaction(async |tx| {
                    let revisions = lease.read_plugin_revisions(tx).await?;
                    lease.commit_plugin_revisions(tx, revisions).await
                })
                .await
                .unwrap();
            lease.release().await;
        };
        let (result, ()) = tokio::join!(delete(app, 7, 32, &request), receipt);
        assert_eq!(result.unwrap(), 0);
        let (active, document): (bool, Value) = mysql
            .fetch_one(
                "SELECT is_active,json FROM kinds WHERE id=50 AND user_id=37 \
             AND kind='InstalledPlugin' AND namespace='default' AND name='receipt'",
                (),
            )
            .await
            .unwrap();
        assert!(!active);
        assert_eq!(document["spec"]["revision"], 1);
        assert_eq!(document["spec"]["writeRevision"], 2);
    }

    // The grant read follows the installation snapshot. Its metadata lock
    // lasts until the DELETE transaction ends, even while Redis is busy.
    async fn wait_for_delete_snapshot(mysql: &brz_mysql::MysqlService) {
        use std::time::Duration;
        tokio::time::timeout(Duration::from_secs(2), async {
            let mut probe = tokio::time::interval(Duration::from_millis(10));
            loop {
                probe.tick().await;
                let locks: i64 = mysql
                    .fetch_one(
                        "SELECT COUNT(*) FROM performance_schema.metadata_locks \
                     WHERE OBJECT_SCHEMA=DATABASE() AND OBJECT_NAME='resource_members' \
                     AND LOCK_TYPE='SHARED_READ' AND LOCK_STATUS='GRANTED'",
                        (),
                    )
                    .await
                    .unwrap();
                if locks > 0 {
                    break;
                }
            }
        })
        .await
        .expect("deletion must read the installation before the receipt commits");
    }

    async fn verify_deleted(mysql: &brz_mysql::MysqlService) {
        for sql in [
            "SELECT COUNT(*) FROM plugins WHERE status='deleted' AND allow_copy=false AND featured_rank=0",
            "SELECT COUNT(*) FROM kinds WHERE id=11 AND is_active=true",
            "SELECT COUNT(*) FROM plugin_device_installations WHERE state='uninstalling'",
        ] {
            assert_eq!(mysql.fetch_one::<_, _, i64>(sql, ()).await.unwrap(), 1);
        }
        assert_eq!(
            mysql
                .fetch_one::<_, _, i64>("SELECT COUNT(*) FROM resource_members", ())
                .await
                .unwrap(),
            0
        );
        assert_eq!(mysql.fetch_one::<_,_,i64>("SELECT COUNT(*) FROM kinds WHERE is_active=false AND json->>'$.spec.installState'='uninstalled' AND json->>'$.spec.enabled'='false'",()).await.unwrap(),2);
    }
}
