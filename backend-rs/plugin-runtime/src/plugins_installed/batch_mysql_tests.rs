// SPDX-License-Identifier: Apache-2.0
//! Fixed read budgets and projections through disposable MySQL.
use super::test_support::{ObservedMysql, seed, with_database};
use crate::permissions::EntityResolvers;
use crate::plugins_marketplace::{MarketplaceQuery, db::UserRepository, list_plugins};
use serde_json::json;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL and Redis; invoked by Rust CI"]
async fn batched_lease_revisions_resolve_aliases_and_detect_missing_names() {
    use super::write_coordination::PluginWriteLease;
    use brz_redis::{RedisService, RedisServiceOptions};

    let address = std::env::var("WEGENT_TEST_REDIS_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let redis = RedisService::noshard_with_options(
        address.clone(),
        [address],
        RedisServiceOptions::default(),
    )
    .await
    .unwrap();
    with_database(move |mysql| async move {
        seed(&mysql, 2).await;
        for (name, expected) in [("PLUGIN-2", true), ("absent", false)] {
            let lease = PluginWriteLease::acquire_names(
                Some(&redis),
                7,
                vec!["plugin-1".to_owned(), name.to_owned()],
            )
            .await
            .unwrap();
            let revisions = mysql
                .with_transaction(async |tx| lease.read_plugin_revisions(tx).await)
                .await;
            lease.release().await;
            if expected {
                assert_eq!(revisions.unwrap().len(), 2);
            } else {
                assert!(revisions.is_err());
            }
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by Rust CI"]
async fn leased_install_reads_exclude_other_rows_in_one_query() {
    use super::report::{DESIRED_INSTALLS_QUERY, load_installation_scope};
    use crate::plugins_marketplace::db::InstalledKindRow;

    with_database(|mysql| async move {
        seed(&mysql, 20).await;
        mysql
            .execute("UPDATE kinds SET user_id=8 WHERE id=2", ())
            .await
            .unwrap();
        mysql
            .execute("UPDATE kinds SET is_active=false WHERE id=3", ())
            .await
            .unwrap();
        let observed = ObservedMysql::new(mysql);
        let rows: Vec<InstalledKindRow> = load_installation_scope(
            &mut &observed,
            DESIRED_INSTALLS_QUERY,
            " ORDER BY kinds.id ASC",
            7,
            Some(&[19, 3, 4, 2, 900, 4]),
        )
        .await
        .unwrap();
        assert_eq!(rows.iter().map(|row| row.id).collect::<Vec<_>>(), [4, 19]);
        assert_eq!(observed.take_reads().len(), 1);
        let rows: Vec<InstalledKindRow> =
            load_installation_scope(&mut &observed, DESIRED_INSTALLS_QUERY, "", 7, Some(&[]))
                .await
                .unwrap();
        assert!(rows.is_empty());
        assert!(observed.take_reads().is_empty());
    })
    .await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by Rust CI"]
async fn marketplace_missing_device_has_constant_reads() {
    for count in [1, 20, 100] {
        with_database(move |mysql| async move {
            seed(&mysql, count).await;
            for id in 1..=count {
                mysql.execute("UPDATE plugins SET name=?,slug=?,catalog_namespace='enterprise',status='published',visibility='public',owner_user_id=7,latest_release_id=? WHERE id=?", (format!("plugin-{id}"),format!("plugin-{id}"),100+id,id)).await.unwrap();
                mysql.execute("INSERT INTO plugin_releases (id,plugin_id,version,status,scan_status) VALUES (?,?,?,'ready','passed')", (100+id,id,format!("1.0.{id}"))).await.unwrap();
            }
            let observed = ObservedMysql::new(mysql.clone());
            let user = UserRepository::find_by_username(&observed, "list-fixture").await.unwrap().unwrap();
            let resolvers = EntityResolvers::<brz_redis::RedisService>::public(mysql.clone());
            observed.take_reads();
            for device in [None, Some(""), Some("host-1"), Some("unknown"), Some("   ")] {
                let response = list_plugins(&observed, None, &resolvers, Some(&user), &MarketplaceQuery { device_id:device.map(str::to_string), ..Default::default() }).await.unwrap();
                let reads = observed.take_reads();
                assert_eq!(reads.len(), if device.is_some_and(|id| !id.is_empty()) { 8 } else { 6 }, "count={count} device={device:?}");
                assert_eq!(response.items.len(), count as usize);
                let body=serde_json::to_value(response).unwrap();
                for item in body["items"].as_array().unwrap() {
                    let id=item["id"].as_i64().unwrap();
                    assert_eq!(item["version"],format!("1.0.{id}"));
                    if matches!(device, Some("unknown" | "   ")) {
                        assert_eq!(item["installed"],false);
                        assert_eq!(item["currentDeviceInstallation"],json!(null));
                    } else {
                        assert_eq!(item["installed"],true);
                    }
                }
            }
            mysql.execute("UPDATE plugins SET visibility='personal',owner_user_id=8 WHERE id=1",()).await.unwrap();
            let result=list_plugins(&observed,None,&resolvers,Some(&user),&MarketplaceQuery { device_id:Some("unknown".into()),q:Some("plugin-1".into()),..Default::default() }).await.unwrap();
            assert!(result.items.iter().all(|item| item.id != 1));
            let candidates = UserRepository::list_published_plugins(&observed, Some(7), None).await.unwrap();
            assert!(candidates.iter().all(|plugin| plugin.id != 1));
            mysql.execute("UPDATE plugins SET owner_user_id=7 WHERE id=1", ()).await.unwrap();
            let owned = UserRepository::list_published_plugins(&observed, Some(7), None).await.unwrap();
            assert!(owned.iter().any(|plugin| plugin.id == 1));
            mysql.execute("UPDATE plugins SET owner_user_id=8,visibility='workspace' WHERE id=1", ()).await.unwrap();
            let workspace = UserRepository::list_published_plugins(&observed, Some(7), None).await.unwrap();
            assert!(workspace.iter().any(|plugin| plugin.id == 1));
            mysql.execute("UPDATE plugins SET visibility='personal' WHERE id=1", ()).await.unwrap();
            mysql.execute(
                "INSERT INTO resource_members (id,resource_type,resource_id,entity_type,entity_id,status)
                 VALUES (1,'PLUGIN',1,'user','7','APPROVED')", (),
            ).await.unwrap();
            let shared = list_plugins(&observed, None, &resolvers, Some(&user), &MarketplaceQuery::default()).await.unwrap();
            assert!(shared.items.iter().any(|item| item.id == 1));
        }).await;
    }
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by Rust CI"]
async fn device_snapshot_limits_record_ids_and_keeps_alias_owners_separate() {
    with_database(|mysql| async move {
        seed(&mysql, 0).await;
        for (id, owner, namespace, active, kind) in [
            (1004_i64, 8_i64, "default", true, "Device"),
            (2000, 7, "other", true, "Device"),
            (2001, 7, "default", false, "Device"),
            (2002, 7, "default", true, "Ghost"),
        ] {
            mysql.execute(
                "INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (?,?,?,?,?,?,?)",
                (id,owner,kind,"host-1",namespace,json!({"spec":{"deviceType":"app","appDeviceId":"host-1"}}).to_string(),active),
            ).await.unwrap();
        }
        let observed = ObservedMysql::new(mysql);
        let mut snapshot = crate::device_identity::DeviceIdentitySnapshot::load(
            &observed,
            vec![
                (7, "app-record-1001".into()),
                (7, "app-record-1004".into()),
                (7, "app-record-2000".into()),
                (7, "app-record-2001".into()),
                (7, "app-record-2002".into()),
                (8, "host-1".into()),
            ],
        ).await.unwrap();
        let reads = observed.take_reads();
        assert_eq!(reads.len(), 1);
        assert!(reads[0].0.contains("kinds.id IN"));
        assert_eq!(snapshot.device_count(), 2);
        assert_eq!(snapshot.resolve(7, "host-1"), "app-record-1001");
        assert_eq!(snapshot.resolve(8, "host-1"), "app-record-1004");
        assert_eq!(snapshot.resolve(7, "device-2"), "device-2");
        assert!(observed.take_reads().is_empty());
    }).await;
}
