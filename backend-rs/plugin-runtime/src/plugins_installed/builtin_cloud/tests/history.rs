use super::*;

pub(super) async fn legacy_manual_history_contract(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
    canonical_id: i64,
) {
    let name = builtin_plugin_names().first().unwrap();
    let canonical = super::super::super::auto_update::kind_name(OFFICIAL_CATALOG, name);
    let (_, _, original) = legacy_history(name);
    let mut document = original;
    document["spec"]["source"]["catalogItemId"] = json!("78001");
    let legacy_name = legacy::kind_name(name);
    mysql
        .execute(
            "UPDATE kinds SET name='saved-canonical-history' WHERE id=?",
            (canonical_id,),
        )
        .await
        .unwrap();
    mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (78001,0,'PluginMarketplaceItem',?,'default',?,false),(78002,7,'InstalledPlugin',?,'default',?,true)",(legacy_name.as_str(),json!({"spec":{"name":name,"visibility":"workspace"}}).to_string(),legacy_name.as_str(),document.to_string())).await.unwrap();
    let personal = json!({"spec":{"source":{"type":"upload","providerKey":"codex-local","pluginKey":name},"installState":"installed","enabled":false}});
    mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (78003,7,'InstalledPlugin',?,'default',?,true)",(legacy_name.as_str(),personal.to_string())).await.unwrap();
    let state = super::mysql::fixture_plugin_state(mysql, redis);
    for explicit_manual in [false, true] {
        if explicit_manual {
            document["spec"]["updatePolicy"] = json!("manual");
        }
        mysql
            .execute(
                "UPDATE kinds SET json=? WHERE id=78002",
                (document.to_string(),),
            )
            .await
            .unwrap();
        let result = reconcile(mysql, Some(redis), 7, "runtime-route", 9001)
            .await
            .unwrap();
        assert_eq!(
            result.created_count + result.updated_count,
            0,
            "the legacy manual package already supplies account intent"
        );
        let changed =
            crate::plugins_installed::catalog_reconcile::reconcile_installed_catalog_refs(
                &mut &*mysql,
                Some(redis),
                &state.entity_resolvers,
                7,
                Some(&[78002, 78003]),
            )
            .await
            .unwrap();
        assert_eq!(
            changed.count, 0,
            "ordinary catalog repair must not infer a modern release by name"
        );
        let retained: InstalledKindRow = mysql.fetch_one(format!("SELECT {KIND_COLUMNS} FROM kinds WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default' AND id=78002"),()).await.unwrap();
        assert_eq!(
            retained.json.0.to_value(),
            document,
            "manual source, package, policy, version and disabled state remain exact"
        );
        let (payload, _) =
            crate::plugins_installed::desired_capabilities::build_local_plugins(&mut &*mysql, 7)
                .await
                .unwrap();
        let delivered = payload["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .find(|plugin| plugin["installed_plugin_id"] == 78002)
            .unwrap();
        assert_eq!(delivered["source"], document["spec"]["source"]);
        assert_eq!(delivered["version"], "0.0.1");
        assert_eq!(delivered["enabled"], false);
        assert_eq!(
            delivered["checksum"],
            document["spec"]["packageRef"]["checksum"]
        );
        assert!(
            !delivered["download_path"]
                .as_str()
                .unwrap()
                .contains("release_id"),
            "the ordinary snapshot still downloads the owned legacy package"
        );
        let duplicates:i64=mysql.fetch_one("SELECT COUNT(*) FROM kinds WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default' AND name=?",(canonical.as_str(),)).await.unwrap();
        assert_eq!(
            duplicates, 0,
            "no canonical duplicate is created beside legacy or personal installs"
        );
    }
    mysql.execute("UPDATE kinds SET is_active=false,json=JSON_SET(json,'$.spec.installState','uninstalled') WHERE id=78002",()).await.unwrap();
    let skipped = reconcile(mysql, Some(redis), 7, "runtime-route", 9001)
        .await
        .unwrap();
    assert_eq!(
        skipped.created_count + skipped.updated_count,
        0,
        "an inactive legacy installation stays opted out even when its old system directory is inactive"
    );
    mysql
        .execute("DELETE FROM kinds WHERE id IN (78001,78002,78003)", ())
        .await
        .unwrap();
    mysql
        .execute(
            "UPDATE kinds SET name=? WHERE id=?",
            (canonical.as_str(), canonical_id),
        )
        .await
        .unwrap();
}

pub(super) async fn device_removal_lock_contract(mysql: &brz_mysql::MysqlService) {
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::sync::Notify;
    let held = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (held_signal, release_wait, locked_mysql) = (held.clone(), release.clone(), mysql.clone());
    let writer = tokio::spawn(async move {
        locked_mysql
            .with_transaction(async |transaction| {
                assert!(
                    read_cloud_record(&mut &mut *transaction, 7, "runtime-route", 9001, true)
                        .await?
                );
                held_signal.notify_one();
                release_wait.notified().await;
                Ok(())
            })
            .await
    });
    tokio::time::timeout(Duration::from_secs(2), held.notified())
        .await
        .unwrap();
    let deletion_mysql = mysql.clone();
    let deletion = tokio::spawn(async move {
        deletion_mysql.execute("UPDATE kinds SET is_active=false WHERE id=9001 AND user_id=7 AND kind='Device' AND namespace='default'",()).await
    });
    tokio::time::timeout(Duration::from_secs(2),async {
        let mut interval = tokio::time::interval(Duration::from_millis(10));
        loop {
            let count:i64 = mysql.fetch_one("SELECT COUNT(*) FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks b ON b.ENGINE_LOCK_ID=w.BLOCKING_ENGINE_LOCK_ID WHERE b.OBJECT_SCHEMA=DATABASE() AND b.OBJECT_NAME='kinds'",()).await.unwrap();
            if count>0 { break; }
            interval.tick().await;
        }
    }).await.expect("device deletion must visibly wait for reconciliation's Device row lock");
    assert!(!deletion.is_finished());
    release.notify_one();
    writer.await.unwrap().unwrap();
    deletion.await.unwrap().unwrap();
    assert!(
        !owned_cloud_record(&mut &*mysql, 7, "runtime-route", 9001)
            .await
            .unwrap()
    );
    assert!(
        reconcile(
            mysql,
            None::<&brz_redis::RedisService>,
            7,
            "runtime-route",
            9001
        )
        .await
        .is_err(),
        "a deletion that commits first must reject before any installation write"
    );
    mysql.execute("UPDATE kinds SET is_active=true WHERE id=9001 AND user_id=7 AND kind='Device' AND namespace='default'",()).await.unwrap();
}
