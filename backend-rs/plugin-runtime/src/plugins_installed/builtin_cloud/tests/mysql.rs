use super::history::{device_removal_lock_contract, legacy_manual_history_contract};
use super::*;

async fn fixture_redis() -> brz_redis::RedisService {
    use brz_redis::{RedisService, RedisServiceOptions};
    use std::time::Duration;
    let redis_address = std::env::var("WEGENT_TEST_REDIS_ADDRESS").expect("local Redis fixture");
    assert!(redis_address.starts_with("127.0.0.1:"));
    RedisService::noshard_with_options(
        redis_address.clone(),
        [redis_address],
        RedisServiceOptions::default().with_timeout(Duration::from_secs(5)),
    )
    .await
    .unwrap()
}

/// Invoked by the existing auto_update_mysql_tests CI selection.
pub(crate) async fn mysql_contract() {
    let redis = fixture_redis().await;
    crate::plugins_installed::test_support::with_database(move |mysql| async move {
        let name = builtin_plugin_names().first().unwrap();
        mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (9001,7,'Device','cloud-fixture','default',?,true)",(json!({"spec":{"deviceType":"cloud","deviceId":"runtime-route"}}).to_string(),)).await.unwrap();
        mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (8999,7,'Device','desktop-fixture','default',?,true)",(json!({"spec":{"deviceType":"app","appDeviceId":"desktop-runtime"}}).to_string(),)).await.unwrap();
        mysql.execute("INSERT INTO plugins (id,catalog_namespace,slug,name,display_name,source_type,source_provider,visibility,status,owner_user_id,latest_release_id) VALUES (9001,'wework-official',?,?,'Builtin','native','wework','public','published',0,9001)",(name.as_str(),name.as_str())).await.unwrap();
        for id in [9001_i64,9002] {
            mysql.execute("INSERT INTO plugin_releases (id,plugin_id,version,status,scan_status) VALUES (?,9001,?,'ready','passed')",(id,format!("1.0.{id}"))).await.unwrap();
        }
        let source_hash = "a".repeat(64);
        mysql.execute("UPDATE plugin_releases SET scan_report_json=? WHERE id=9001",(json!({"provenance":{"sourceHash":source_hash}}).to_string(),)).await.unwrap();
        #[derive(brz_mysql::FromMysqlRow)]
        struct SourceHash { source_hash: Option<String> }
        let projected: SourceHash = mysql.fetch_one("SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(scan_report_json,'$.provenance.sourceHash')) AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci AS source_hash FROM plugin_releases WHERE id=9001",()).await.unwrap();
        assert_eq!(projected.source_hash.as_deref(),Some(source_hash.as_str()),"warm-publication source hashes decode through the same SDK character projection");
        assert!(!owned_cloud_record(&mut &mysql,8,"runtime-route",9001).await.unwrap(),"another account cannot use this record");
        assert!(!owned_cloud_record(&mut &mysql,7,"wrong-route",9001).await.unwrap(),"record ID does not authorize a different route");
        device_removal_lock_contract(&mysql).await;
        let binding = crate::device_identity::DeviceBinding::from_owned_record(7, &crate::device_identity::DeviceKindRow {
            id: 9001, name: "cloud-fixture".into(), json: json!({"spec":{"deviceType":"cloud","deviceId":"runtime-route"}}),
        }).unwrap();
        let desktop_binding = crate::device_identity::DeviceBinding::from_owned_record(7, &crate::device_identity::DeviceKindRow {
            id: 8999, name: "desktop-fixture".into(), json: json!({"spec":{"deviceType":"app","appDeviceId":"desktop-runtime"}}),
        }).unwrap();
        let unchanged = reconcile_bound(mysql.clone(), None, 7, &desktop_binding, "desktop-noop").await.unwrap();
        assert_eq!(unchanged.created_count + unchanged.updated_count, 0, "desktop sync must not create cloud defaults or require Redis");
        assert!(load_snapshot(&mut &mysql,7).await.unwrap().is_none());
        assert!(reconcile_bound(mysql.clone(),Some(redis.clone()),8,&binding,"wrong-owner").await.is_err(), "an owned binding never authorizes another account");
        assert!(history_cache::refresh(&mysql,Some(&redis),7).await.unwrap());
        let created = reconcile_bound(mysql.clone(),Some(redis.clone()),7,&binding,"ordinary-device-reconcile").await.unwrap();
        assert_eq!(created.created_count,1);
        assert_eq!(reconcile_bound(mysql.clone(),Some(redis.clone()),7,&binding,"ordinary-device-repeat").await.unwrap().created_count,0);
        periodic_contract(&mysql,&binding,&desktop_binding).await;
        let (desktop,_) = super::super::super::desired_capabilities::build_local_plugins(&mut &mysql,7).await.unwrap();
        assert!(desktop["plugins"].as_array().unwrap().is_empty(),"cloud defaults do not create a second desktop installation");
        for count in [0,1,100] {
            if count>0 {
                let values: Vec<_> = (0..count).map(|index| format!("(7,'InstalledPlugin','unrelated-{count}-{index}','default',JSON_OBJECT(),true)")).collect();
                mysql.execute(format!("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active) VALUES {}",values.join(",")),()).await.unwrap();
            }
            let observed = crate::plugins_installed::test_support::ObservedMysql::new(mysql.clone());
            let unchanged = reconcile(&observed,Some(&redis),7,"runtime-route",9001).await.unwrap();
            assert_eq!(unchanged.created_count+unchanged.updated_count,0);
            assert_eq!(observed.take_reads().len(),5,"no-op query count is independent of unrelated account installations");
        }
        let snapshot = load_snapshot(&mut &mysql,7).await.unwrap().unwrap();
        let installed = snapshot.installations.values().next().unwrap();
        let installed_id = installed.id;
        // This probe exercises target projection rather than object-store signing.
        // The fixture release has no package bytes, so keep its native configuration.
        mysql.execute("UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.packageRef') WHERE id=?",(installed_id,)).await.unwrap();
        registration_alias_snapshot(&mysql,&redis,installed_id).await;
        registration_binding_change(&mysql,&redis,installed_id).await;
        target_lifecycle_contract(&mysql,installed_id,&installed.json.0.to_value()).await;
        mysql.execute("UPDATE kinds SET json=? WHERE id=?",(installed.json.0.to_value().to_string(),installed_id)).await.unwrap();
        mysql.execute("ALTER TABLE kinds MODIFY kind VARCHAR(50) NOT NULL DEFAULT '', MODIFY name VARCHAR(100) NOT NULL DEFAULT '', MODIFY namespace VARCHAR(100) NOT NULL DEFAULT ''",()).await.unwrap();
        let migration: Value = serde_json::from_str(include_str!("../../../../../migrations/revisions/d2b9e7c4a6f1.json")).unwrap();
        mysql.execute(migration["upgrade"][0]["sql"][0].as_str().unwrap(),()).await.unwrap();
        let device_values: Vec<_> = (0..100).map(|index|format!("(7,'Device','unrelated-device-{index}','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','local')),true)")).collect();
        mysql.execute(format!("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active) VALUES {}",device_values.join(",")),()).await.unwrap();
        let explain: String = mysql.fetch_one("EXPLAIN FORMAT=JSON SELECT json FROM kinds WHERE user_id=7 AND kind='Device' AND namespace='default' AND name='cloud-fixture' AND is_active=true LIMIT 1",()).await.unwrap();
        let explain: Value = serde_json::from_str(&explain).unwrap();
        assert_eq!(explain["query_block"]["table"]["key"],"idx_kinds_name_kind_ns_active","the Device lookup uses the shipped index");
        assert_eq!(explain["query_block"]["table"]["rows_examined_per_scan"],1,"first-install Device lookup examines one indexed record");
        let observed = crate::plugins_installed::test_support::ObservedMysql::new(mysql.clone());
        let item = crate::plugins_installed::kind_to_item(&crate::plugins_installed::KindRow { id:installed_id,json:installed.json.0.to_value() }).unwrap();
        let mut cloud_items = vec![item.clone()];
        crate::plugins_installed::list::enrich_device_list(&observed,7,&mut cloud_items,Some("cloud-fixture")).await.unwrap();
        assert_eq!(cloud_items.len(),1,"a cloud target without a receipt retains its desired builtin");
        let reads = observed.take_reads();
        assert_eq!(reads.len(),2,"zero-receipt projection reads one installation batch and one indexed Device regardless of 100 unrelated devices");
        assert!(reads[1].0.contains("AND name=?"),"the new branch must constrain the canonical Device name");
        let mut alias_items = vec![item.clone()];
        crate::plugins_installed::list::enrich_device_list(&observed,7,&mut alias_items,Some("runtime-route")).await.unwrap();
        assert_eq!(alias_items.len(),1,"a valid raw Runtime alias without receipts retains the account intent");
        assert_eq!(alias_items[0]["status"]["devices"],json!([]),"an unresolved view cannot invent a device receipt");
        assert_eq!(alias_items[0]["spec"]["installState"],"not_installed");
        assert_eq!(observed.take_reads().len(),2,"an unresolved Runtime alias uses no account-wide Device scan");
        let mut desktop_items = vec![item];
        crate::plugins_installed::list::enrich_device_list(&observed,7,&mut desktop_items,Some("app-record-8999")).await.unwrap();
        assert!(desktop_items.is_empty(),"the same cloud default is omitted from the desktop view");
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.enabled',false,'$.spec.componentStates',JSON_OBJECT('mcp/search',false)) WHERE id=?",(installed_id,)).await.unwrap();
        mysql.execute("UPDATE plugins SET latest_release_id=9002 WHERE id=9001",()).await.unwrap();
        let stale = plan(&load_snapshot(&mut &mysql,7).await.unwrap().unwrap()).unwrap().0;
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.writeRevision',99) WHERE id=?",(installed_id,)).await.unwrap();
        let rejected = mysql.with_transaction(async |tx| write_mutations(tx,7,&stale).await).await;
        assert!(rejected.is_err(),"the batched CAS rejects a changed installation fence");
        let (first,second) = tokio::join!(reconcile_bound(mysql.clone(),Some(redis.clone()),7,&binding,"automatic-update-1"),reconcile_bound(mysql.clone(),Some(redis.clone()),7,&binding,"automatic-update-2"));
        assert_eq!(first.unwrap().updated_count+second.unwrap().updated_count,1);
        let snapshot = load_snapshot(&mut &mysql,7).await.unwrap().unwrap();
        let document = snapshot.installations.values().next().unwrap().json.0.to_value();
        assert_eq!(document["spec"]["enabled"],false);
        assert_eq!(document["spec"]["componentStates"],json!({"mcp/search":false}));
        assert_eq!(document["spec"]["sourcePayload"]["builtinCloud"],true);
        assert_eq!(document["spec"]["releaseId"],9002);
        mysql.execute("UPDATE kinds SET is_active=false,json=JSON_SET(json,'$.spec.installState','uninstalled') WHERE id=?",(installed_id,)).await.unwrap();
        let skipped = reconcile_bound(mysql.clone(),Some(redis.clone()),7,&binding,"automatic-uninstall").await.unwrap();
        assert_eq!(skipped.created_count+skipped.updated_count,0,"registration must preserve uninstall intent");
        legacy_manual_history_contract(&mysql,&redis,installed_id).await;
        large_batch_documents_preserve_json_and_fences(&mysql).await;
        super::history::modern_alias_history_contract(&mysql,&redis).await;
        super::cache::history_cache_contract(&mysql,&redis).await;
    }).await;
}

async fn target_lifecycle_contract(
    mysql: &brz_mysql::MysqlService,
    builtin_id: i64,
    document: &Value,
) {
    use crate::plugins_installed::record_sync_result::{
        SyncResult, record_device_sync_result_for_installs,
    };
    let other_name = builtin_plugin_names().iter().nth(1).unwrap();
    mysql.execute("INSERT INTO plugins (id,catalog_namespace,slug,name,status,owner_user_id) VALUES (9003,'wework-official',?,?,'published',77)",(other_name.as_str(),other_name.as_str())).await.unwrap();
    let mut other = document.clone();
    other["spec"]["pluginId"] = json!(9003);
    other["spec"].as_object_mut().unwrap().remove("packageRef");
    mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (8900,7,'InstalledPlugin','non-system-marked','default',?,true)",(other.to_string(),)).await.unwrap();
    let hidden = hidden_installations(
        &mut &*mysql,
        false,
        BTreeMap::from([(builtin_id, 9001), (8900, 9003)]),
    )
    .await
    .unwrap();
    assert_eq!(
        hidden,
        BTreeSet::from([builtin_id]),
        "only the system-owned official catalog is cloud-only"
    );
    let ids = [builtin_id, 8900];
    let pending = crate::plugins_installed::sync_device::ensure_pending_for_installs(
        &mut &*mysql,
        7,
        "app-record-8999",
        None,
        Some(&ids),
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        pending, 1,
        "desktop pending writes retain the non-system marked installation only"
    );
    mysql.execute("INSERT INTO plugin_device_installations (installed_kind_id,user_id,device_id,desired_release_id,actual_release_id,state) VALUES (?,7,'app-record-8999',9001,9001,'installed')",(builtin_id,)).await.unwrap();
    let ack = SyncResult::from_ack(
        "app-record-8999",
        &json!({"success":true,"scope":"all","plugins":[{"id":builtin_id,"status":"ok"}]}),
    );
    record_device_sync_result_for_installs(&mut &*mysql, 7, &ack, None, Some(&ids), None)
        .await
        .unwrap();
    let rows: Vec<i64> = mysql.fetch_all("SELECT installed_kind_id FROM plugin_device_installations WHERE user_id=7 AND device_id='app-record-8999' ORDER BY installed_kind_id",()).await.unwrap();
    assert_eq!(
        rows,
        vec![8900],
        "a legacy ACK neither creates nor retains a cloud-only desktop receipt"
    );
    let cloud = crate::plugins_installed::sync_device::ensure_pending_for_installs(
        &mut &*mysql,
        7,
        "cloud-fixture",
        None,
        Some(&[builtin_id]),
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        cloud, 1,
        "the same builtin stays eligible for a cloud pending receipt"
    );
    mysql
        .execute(
            "DELETE FROM plugin_device_installations WHERE user_id=7",
            (),
        )
        .await
        .unwrap();
    mysql
        .execute("DELETE FROM kinds WHERE id=8900", ())
        .await
        .unwrap();
}

async fn registration_alias_snapshot(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
    installed_id: i64,
) {
    use crate::plugins_installed::registration_sync::{CapabilityDispatch, DispatchOutcome};
    use brz_redis::Redis;

    struct Probe(std::sync::Mutex<Option<Value>>);
    #[async_trait::async_trait]
    impl CapabilityDispatch for Probe {
        async fn dispatch(
            &self,
            socket_id: &str,
            payload: &Value,
            _: std::time::Duration,
        ) -> DispatchOutcome {
            assert_eq!(socket_id, "builtin-registration-socket");
            *self.0.lock().unwrap() = Some(payload.clone());
            DispatchOutcome::Cancelled
        }
    }
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.appDeviceId','cloud-fixture') WHERE id=8999",()).await.unwrap();
    let mut state = fixture_plugin_state(mysql, redis);
    let observed = binding_contract_rpc(&mut state).await;
    for features in [json!({}), json!({"pluginSync":{"protocolVersion":2}})] {
        let versioned = features.get("pluginSync").is_some();
        let key = "device:online:7:runtime-route";
        redis
            .set(
                key,
                json!({"socket_id":"builtin-registration-socket","runtime_features":features})
                    .to_string(),
            )
            .await
            .unwrap();
        let probe = Probe(std::sync::Mutex::new(None));
        assert_cloud_read_target(mysql, installed_id, false).await;
        let result =
            crate::sync_registration_capabilities(&state, 7, "runtime-route", true, &probe).await;
        let explicit = crate::plugins_installed::sync_device::sync_latest_device_capabilities(
            &state,
            7,
            "runtime-route",
        )
        .await
        .unwrap();
        assert_eq!(
            explicit.device_id, "runtime-route",
            "the public result retains the caller's dispatch address"
        );
        assert!(
            explicit.success,
            "explicit sync must reach the cloud rather than the colliding App: {:?}",
            explicit.error
        );
        assert!(
            explicit.to_value().get("device_binding").is_none(),
            "internal binding is never serialized"
        );
        crate::plugins_installed::record_sync_result::record_device_sync_result_for_installs(
            &mut &*mysql,
            7,
            &explicit,
            None,
            Some(&[installed_id]),
            None,
        )
        .await
        .unwrap();
        let receipts:Vec<String>=mysql.fetch_all("SELECT device_id FROM plugin_device_installations WHERE user_id=7 AND installed_kind_id=?",(installed_id,)).await.unwrap();
        assert_eq!(
            receipts,
            vec!["cloud-fixture"],
            "only the resolved cloud owns the receipt"
        );
        assert_cloud_read_target(mysql, installed_id, true).await;
        // A later unrelated App operation must not reinterpret that persisted key.
        let app = crate::plugins_installed::record_sync_result::SyncResult::from_ack(
            "app-record-8999",
            &json!({"success":true,"scope":"all"}),
        );
        crate::plugins_installed::record_sync_result::record_device_sync_result_for_installs(
            &mut &*mysql,
            7,
            &app,
            None,
            Some(&[installed_id]),
            None,
        )
        .await
        .unwrap();
        let retained:Vec<String>=mysql.fetch_all("SELECT device_id FROM plugin_device_installations WHERE user_id=7 AND installed_kind_id=?",(installed_id,)).await.unwrap();
        assert_eq!(
            retained,
            vec!["cloud-fixture"],
            "unbound App receipt cleanup cannot steal a canonical cloud receipt"
        );
        mysql
            .execute(
                "DELETE FROM plugin_device_installations WHERE user_id=7 AND installed_kind_id=?",
                (installed_id,),
            )
            .await
            .unwrap();
        assert!(
            explicit.desired_plugin_snapshot.as_ref().unwrap()["plugins"]
                .as_array()
                .unwrap()
                .iter()
                .any(|plugin| plugin["installed_plugin_id"] == installed_id),
            "explicit zero-receipt alias sync includes the builtin before dispatch"
        );
        let row:crate::device_identity::DeviceKindRow=mysql.fetch_one("SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds WHERE id=9001",()).await.unwrap();
        let binding = crate::device_identity::DeviceBinding::from_owned_record(7, &row).unwrap();
        assert_eq!(
            crate::prepare_plugins_for_registered_device_bound(&state, 7, &binding).await,
            crate::PluginPreparation::Ready
        );
        let prepared:Vec<String>=mysql.fetch_all("SELECT device_id FROM plugin_device_installations WHERE user_id=7 AND installed_kind_id=?",(installed_id,)).await.unwrap();
        assert_eq!(
            prepared,
            vec!["cloud-fixture"],
            "deferred prepare pins the cloud despite the colliding App alias"
        );
        struct BoundAck(std::sync::atomic::AtomicUsize);
        #[async_trait::async_trait]
        impl CapabilityDispatch for BoundAck {
            async fn dispatch(
                &self,
                socket_id: &str,
                payload: &Value,
                _: std::time::Duration,
            ) -> DispatchOutcome {
                assert_eq!(socket_id, "builtin-registration-socket");
                assert_eq!(payload["device_id"], "runtime-route");
                self.0.fetch_add(1, Ordering::SeqCst);
                let items:Vec<_>=payload["plugins"].as_array().unwrap().iter().map(|plugin| {
                    let mut item=json!({"id":plugin["installed_plugin_id"],"status":"synced","operation":"upsert","generation":payload["plugin_sync"]["generation"]});
                    for field in ["version","checksum"] {if let Some(value)=plugin.get(field) {item[field]=value.clone();}}
                    item
                }).collect();
                let mut ack = json!({"success":true,"scope":"all","plugins":items});
                if let Some(metadata) = payload.get("plugin_sync") {
                    ack["plugin_sync"] = metadata.clone();
                }
                DispatchOutcome::Ack(json!([ack]))
            }
        }
        let bound_probe = BoundAck(Default::default());
        let delivered =
            crate::sync_registration_capabilities_bound(&state, 7, &binding, true, &bound_probe)
                .await
                .unwrap();
        assert!(delivered.success, "bound deferred dispatch succeeds");
        crate::record_registration_sync_result(&state, 7, &delivered).await;
        let receipts:Vec<String>=mysql.fetch_all("SELECT device_id FROM plugin_device_installations WHERE user_id=7 AND installed_kind_id=?",(installed_id,)).await.unwrap();
        assert_eq!(
            receipts,
            vec!["cloud-fixture"],
            "bound receipt remains on the cloud record"
        );
        for change in [
            "is_active=false",
            "json=JSON_SET(json,'$.spec.deviceType','app')",
            "json=JSON_SET(json,'$.spec.deviceId','replacement-route')",
        ] {
            mysql
                .execute(format!("UPDATE kinds SET {change} WHERE id=9001"), ())
                .await
                .unwrap();
            let rejected = crate::sync_registration_capabilities_bound(
                &state,
                7,
                &binding,
                true,
                &bound_probe,
            )
            .await
            .unwrap();
            assert!(
                !rejected.success,
                "a queued deleted/retyped/rebound record is rejected"
            );
            assert_eq!(
                bound_probe.0.load(Ordering::SeqCst),
                1,
                "invalid binding never dispatches to another App/route"
            );
            mysql
                .execute(
                    "UPDATE kinds SET json=?,is_active=true WHERE id=9001",
                    (row.json.to_string(),),
                )
                .await
                .unwrap();
        }
        mysql
            .execute(
                "DELETE FROM plugin_device_installations WHERE user_id=7 AND installed_kind_id=?",
                (installed_id,),
            )
            .await
            .unwrap();
        redis.del(key).await.unwrap();
        assert!(
            result.is_none(),
            "the projection probe stops before acknowledging delivery"
        );
        let payload = probe
            .0
            .into_inner()
            .unwrap()
            .expect("registration dispatched its first snapshot");
        assert_eq!(payload["device_id"], "runtime-route");
        assert_eq!(payload.get("plugin_sync").is_some(), versioned);
        assert!(
            payload["plugins"]
                .as_array()
                .unwrap()
                .iter()
                .any(|plugin| plugin["installed_plugin_id"] == installed_id),
            "a zero-receipt cloud alias includes its builtin on the first registration snapshot"
        );
    }
    assert_eq!(
        observed.lock().unwrap().len(),
        2,
        "both legacy and v2 explicit snapshots used the real Redis dispatch"
    );
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.appDeviceId','desktop-runtime') WHERE id=8999",()).await.unwrap();
}

async fn assert_cloud_read_target(
    mysql: &brz_mysql::MysqlService,
    installed_id: i64,
    delivered: bool,
) {
    let row:InstalledKindRow=mysql.fetch_one(format!("SELECT {KIND_COLUMNS} FROM kinds WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default' AND id=?"),(installed_id,)).await.unwrap();
    let item = crate::plugins_installed::kind_to_item(&crate::plugins_installed::KindRow {
        id: installed_id,
        json: row.json.0.to_value(),
    })
    .unwrap();
    let mut cloud = vec![item.clone()];
    crate::plugins_installed::list::enrich_device_list(mysql, 7, &mut cloud, Some("cloud-fixture"))
        .await
        .unwrap();
    assert_eq!(
        cloud.len(),
        1,
        "canonical cloud eligibility is stable across its first receipt"
    );
    let devices = cloud[0]["status"]["devices"].as_array().unwrap();
    assert_eq!(devices.len(), usize::from(delivered));
    if delivered {
        assert_eq!(devices[0]["deviceId"], "cloud-fixture");
    }
    let mut app = vec![item];
    crate::plugins_installed::list::enrich_device_list(mysql, 7, &mut app, Some("app-record-8999"))
        .await
        .unwrap();
    assert!(
        app.is_empty(),
        "the explicit App record still excludes the cloud default"
    );
}

async fn binding_contract_rpc(
    state: &mut PluginState,
) -> std::sync::Arc<std::sync::Mutex<Vec<Value>>> {
    use brz_redis::Redis;
    // Exercise readiness and dispatch through the same dedicated publisher,
    // separate from the application Redis connection used for plugin leases.
    let redis = fixture_redis().await;
    let address = std::env::var("WEGENT_TEST_REDIS_ADDRESS").unwrap();
    let (host, port) = address.rsplit_once(':').unwrap();
    let rpc = crate::socketio_rpc::SocketIoRpc::start(&crate::config::RedisConfig {
        host: host.into(),
        port: port.parse().unwrap(),
        db: 0,
        password: None,
        slave: None,
    });
    let ready = std::sync::Arc::new(tokio::sync::Notify::new());
    let observed = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let (sink_ready, sink_observed, weak) = (
        ready.clone(),
        observed.clone(),
        std::sync::Arc::downgrade(&rpc),
    );
    rpc.set_emit_sink(std::sync::Arc::new(move |message| {
        if message["event"]=="builtin-binding-ready" { sink_ready.notify_one();return; }
        if message["event"]!="device:sync_capabilities" {return;}
        assert_eq!(message["room"],"builtin-registration-socket","the App socket must never receive the cloud snapshot");
        let payload=&message["data"][0];
        assert_eq!(payload["device_id"],"runtime-route");
        let plugins:Vec<_>=payload["plugins"].as_array().unwrap().iter().map(|plugin| {
            let mut item=json!({"id":plugin["installed_plugin_id"],"status":"synced","operation":"upsert","generation":payload["plugin_sync"]["generation"]});
            for field in ["version","checksum"] { if let Some(value)=plugin.get(field) { item[field]=value.clone(); } }
            item
        }).collect();
        let mut ack=json!({"success":true,"scope":payload.get("scope").cloned().unwrap_or_else(||json!("all")),"plugins":plugins});
        if let Some(metadata)=payload.get("plugin_sync") {ack["plugin_sync"]=metadata.clone();}
        let callback=&message["callback"];
        let (sid,namespace,id)=(callback[0].as_str().unwrap().to_owned(),callback[1].as_str().unwrap().to_owned(),callback[2].as_u64().unwrap());
        sink_observed.lock().unwrap().push(message);
        assert!(weak.upgrade().unwrap().deliver_local(&sid,&namespace,id,&json!([ack])));
    }));
    tokio::time::timeout(std::time::Duration::from_secs(5),async {
        let mut probe=tokio::time::interval(std::time::Duration::from_millis(10));
        loop {
            tokio::select! {
                ()=ready.notified()=>break,
                _=probe.tick()=>{redis.publish("socketio",crate::socketio_emit::emit_message("builtin-binding-ready","[]","/local-executor","fixture-ready")).await.unwrap();}
            }
        }
    }).await.expect("the real Redis adapter subscription must become observable");
    state.socketio_rpc = Some(rpc);
    state.socketio_redis = Some(redis);
    observed
}

pub(super) fn fixture_plugin_state(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
) -> PluginState {
    PluginState {
        devices: None,
        mysql: mysql.clone(),
        redis: Some(redis.clone()),
        auth: crate::config::AuthConfig {
            jwt_key: "builtin-registration-contract".into(),
            legacy_jwt_keys: vec![],
            algorithm: "HS256".into(),
        },
        attachment_http: brz_http::Client::new(),
        entity_resolvers: crate::permissions::EntityResolvers::public(mysql.clone()),
        socketio_rpc: None,
        socketio_redis: None,
        builtin_history: Default::default(),
        write_tracker: std::sync::Arc::default(),
    }
}

async fn registration_binding_change(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
    installed_id: i64,
) {
    use crate::plugins_installed::registration_sync::{CapabilityDispatch, DispatchOutcome};
    use brz_redis::Redis;
    mysql.execute("UPDATE kinds SET json=JSON_SET(JSON_REMOVE(json,'$.spec.deviceId'),'$.spec.cloudConfig',JSON_OBJECT('deviceId','runtime-route')) WHERE id=9001 AND user_id=7 AND kind='Device' AND namespace='default'",()).await.unwrap();
    struct RebindingProbe {
        mysql: brz_mysql::MysqlService,
        installed_id: i64,
        calls: std::sync::atomic::AtomicUsize,
    }
    #[async_trait::async_trait]
    impl CapabilityDispatch for RebindingProbe {
        async fn dispatch(
            &self,
            socket_id: &str,
            _: &Value,
            _: std::time::Duration,
        ) -> DispatchOutcome {
            assert_eq!(
                self.calls.fetch_add(1, Ordering::SeqCst),
                0,
                "the cloud snapshot must never reach the replacement App socket"
            );
            assert_eq!(socket_id, "builtin-registration-socket");
            self.mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (8998,7,'Device','runtime-route','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','app')),true)",()).await.unwrap();
            self.mysql
                .execute(
                    "UPDATE kinds SET json=JSON_SET(json,'$.spec.enabled',false) WHERE id=?",
                    (self.installed_id,),
                )
                .await
                .unwrap();
            DispatchOutcome::Ack(json!([{"success":true}]))
        }
    }
    let cloud_key = "device:online:7:runtime-route";
    let app_key = "device:online:7:app-record-8998";
    redis
        .set(
            app_key,
            json!({"socket_id":"replacement-app-socket"}).to_string(),
        )
        .await
        .unwrap();
    let probe = RebindingProbe {
        mysql: mysql.clone(),
        installed_id,
        calls: Default::default(),
    };
    let mut state = fixture_plugin_state(mysql, redis);
    let observed = binding_contract_rpc(&mut state).await;
    for versioned in [false, true] {
        let features = if versioned {
            json!({"pluginSync":{"protocolVersion":2}})
        } else {
            json!({})
        };
        redis
            .set(
                cloud_key,
                json!({"socket_id":"builtin-registration-socket","runtime_features":features})
                    .to_string(),
            )
            .await
            .unwrap();
        let binding = crate::device_identity::resolve_plugin_runtime_binding_on(
            &mut &*mysql,
            7,
            "runtime-route",
        )
        .await
        .unwrap()
        .unwrap();
        let snapshot = crate::plugins_installed::sync_device::load_plugins_payload(
            &state, 7, &binding, versioned,
        )
        .await
        .unwrap();
        let delivered = crate::plugins_installed::sync_device::sync_device_payload(
            &state,
            7,
            "runtime-route",
            &snapshot.payload,
            None,
            std::time::Duration::from_secs(1),
            Some(&snapshot.binding),
        )
        .await
        .unwrap();
        assert!(
            delivered.success,
            "cloudConfig-only plugin dispatch (v2={versioned}): {:?}",
            delivered.error
        );
        assert_eq!(
            delivered.device_id, "runtime-route",
            "the public result retains the original cloudConfig route"
        );
        assert_eq!(
            observed.lock().unwrap().len(),
            1,
            "the original route receives its actual Socket frame and successful ACK"
        );
        observed.lock().unwrap().clear();
        if versioned {
            periodic_round_trip(&state, &observed).await;
        }
        mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (8998,7,'Device','runtime-route','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','app')),true)",()).await.unwrap();
        let result = crate::plugins_installed::sync_device::sync_device_payload(
            &state,
            7,
            "runtime-route",
            &snapshot.payload,
            None,
            std::time::Duration::from_secs(1),
            Some(&snapshot.binding),
        )
        .await
        .unwrap();
        assert_eq!(
            result.error.as_deref(),
            Some("Device binding changed; retry synchronization"),
            "plugins-only snapshots remain bound across rebinds (v2={versioned})"
        );
        assert!(
            observed.lock().unwrap().is_empty(),
            "no plugins-only snapshot reaches the replacement socket"
        );
        mysql
            .execute("DELETE FROM kinds WHERE id=8998", ())
            .await
            .unwrap();
    }
    redis
        .set(
            cloud_key,
            json!({"socket_id":"builtin-registration-socket"}).to_string(),
        )
        .await
        .unwrap();
    let result = crate::sync_registration_capabilities(
        &fixture_plugin_state(mysql, redis),
        7,
        "runtime-route",
        true,
        &probe,
    )
    .await
    .unwrap();
    assert!(!result.success);
    assert_eq!(
        result.error.as_deref(),
        Some("Device binding changed; retry synchronization")
    );
    assert_eq!(probe.calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        result.device_id, "runtime-route",
        "the public result retains the request even when its alias changes during the ACK"
    );
    crate::plugins_installed::record_sync_result::record_device_sync_result_for_installs(
        &mut &*mysql,
        7,
        &result,
        None,
        Some(&[installed_id]),
        None,
    )
    .await
    .unwrap();
    let receipts: Vec<String> = mysql.fetch_all("SELECT device_id FROM plugin_device_installations WHERE user_id=7 AND installed_kind_id=?",(installed_id,)).await.unwrap();
    assert_eq!(
        receipts,
        vec!["cloud-fixture"],
        "the original cloud records its failed attempt and the replacement App receives no receipt"
    );
    mysql
        .execute(
            "DELETE FROM plugin_device_installations WHERE user_id=7 AND installed_kind_id=?",
            (installed_id,),
        )
        .await
        .unwrap();
    mysql
        .execute("DELETE FROM kinds WHERE id=8998", ())
        .await
        .unwrap();
    mysql
        .execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.spec.enabled',true) WHERE id=?",
            (installed_id,),
        )
        .await
        .unwrap();
    mysql.execute("UPDATE kinds SET json=JSON_SET(JSON_REMOVE(json,'$.spec.cloudConfig'),'$.spec.deviceId','runtime-route') WHERE id=9001 AND user_id=7 AND kind='Device' AND namespace='default'",()).await.unwrap();
    redis.del(cloud_key).await.unwrap();
    redis.del(app_key).await.unwrap();
}

async fn large_batch_documents_preserve_json_and_fences(mysql: &impl Mysql) {
    let before = json!({"spec":{"revision":4,"writeRevision":6,"releaseId":9001}}).to_string();
    mysql.execute(
        "INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (91001,7,'InstalledPlugin','builtin-json-small','default',?,true),(91002,7,'InstalledPlugin','builtin-json-large','default',?,true)",
        (before.as_str(),before.as_str()),
    ).await.unwrap();
    let mut mutations: Vec<_> = [
        ("builtin-json-small", "small".to_owned()),
        ("builtin-json-large", "内置插件更新🙂".repeat(10_000)),
    ]
    .into_iter()
    .enumerate()
    .map(|(index, (name, logo))| Mutation {
        id: Some(91001 + index as i64),
        name: name.to_owned(),
        document: json!({"spec":{
            "releaseId":9002,"revision":5,"writeRevision":7,"enabled":false,
            "sourcePayload":{"builtinCloud":true},"interface":{"logo":logo}
        }}),
        revision: 4,
        write_revision: 6,
    })
    .collect();
    assert!(mutations[1].document.to_string().len() > usize::from(u16::MAX));
    mysql
        .with_transaction(async |tx| write_mutations(tx, 7, &mutations).await)
        .await
        .unwrap();
    let query = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default' AND id IN (91001,91002) ORDER BY id"
    );
    let rows: Vec<InstalledKindRow> = mysql.fetch_all(&query, ()).await.unwrap();
    assert_eq!(rows.len(), 2);
    let committed: Vec<_> = rows.iter().map(|row| row.json.0.to_value()).collect();
    for (actual, mutation) in committed.iter().zip(&mutations) {
        assert!(
            actual == &mutation.document,
            "The complete Unicode document must round-trip"
        );
        assert_eq!(actual["spec"]["revision"], 5);
        assert_eq!(actual["spec"]["writeRevision"], 7);
    }
    for mutation in &mut mutations {
        mutation.revision = 5;
        mutation.write_revision = 7;
        mutation.document["spec"]["releaseId"] = json!(9003);
        mutation.document["spec"]["revision"] = json!(6);
        mutation.document["spec"]["writeRevision"] = json!(8);
    }
    mutations[1].revision = 4;
    let error = mysql
        .with_transaction(async |tx| write_mutations(tx, 7, &mutations).await)
        .await
        .unwrap_err();
    assert_eq!(
        super::super::super::write_coordination::plugin_write_error_code(&error),
        Some("plugin_write_conflict")
    );
    let rolled_back: Vec<InstalledKindRow> = mysql.fetch_all(&query, ()).await.unwrap();
    assert_eq!(rolled_back.len(), 2);
    for (row, expected) in rolled_back.iter().zip(&committed) {
        assert!(
            row.json.0.to_value() == *expected,
            "One stale fence rolls back the entire batch"
        );
    }
}

async fn periodic_contract(
    mysql: &brz_mysql::MysqlService,
    cloud: &crate::device_identity::DeviceBinding,
    desktop: &crate::device_identity::DeviceBinding,
) {
    use crate::plugins_installed::periodic_policy::stamp;
    let revision: i64 = mysql.fetch_one("SELECT CAST(JSON_EXTRACT(json,'$.spec.desiredRevision') AS SIGNED) FROM kinds WHERE user_id=7 AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",()).await.unwrap();
    assert_eq!(revision, 1, "one builtin creation and one no-op");
    let before = stamp(&mut &*mysql, 7, cloud, true).await.unwrap().unwrap();
    assert!(
        stamp(&mut &*mysql, 7, cloud, false)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        stamp(&mut &*mysql, 7, desktop, false)
            .await
            .unwrap()
            .is_some(),
        "desktop skips hidden defaults"
    );
    // Keep fixture identities and grants unchanged for the remaining lifecycle checks.
    let result: MysqlResult<()> = mysql.with_transaction(async |tx| {
        let mut query=&mut *tx;
        query.execute("INSERT INTO plugin_device_installations(installed_kind_id,user_id,device_id,desired_release_id,actual_release_id,state) SELECT id,7,?,9001,9001,'installed' FROM kinds WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default' AND is_active=true",(cloud.canonical_id(),)).await?;
        assert_eq!(stamp(&mut query,7,cloud,false).await?,Some(before));
        query.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.enabled',CAST('false' AS JSON),'$.spec.revision',2) WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default'",()).await?;
        query.execute("UPDATE plugins SET visibility='workspace' WHERE id=9001",()).await?;
        let disabled=stamp(&mut query,7,cloud,false).await?.unwrap();
        query.execute("INSERT INTO resource_members(id,resource_type,resource_id,status) VALUES (9123,'Plugin',9001,'approved')",()).await?;
        assert!(stamp(&mut query,7,cloud,false).await?.is_none(),"dynamic membership requires reconciliation");
        query.execute("UPDATE kinds SET is_active=false WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default'",()).await?;
        let removed=stamp(&mut query,7,cloud,false).await?.unwrap();
        assert_ne!(removed,disabled);
        Err(coordination_error("rollback_periodic_fixture"))
    }).await;
    assert!(
        matches!(result,Err(brz_mysql::MysqlError::InvalidQuery {reason}) if reason=="rollback_periodic_fixture")
    );
}

async fn periodic_round_trip(state: &PluginState, observed: &std::sync::Mutex<Vec<Value>>) {
    // The HTTP error intentionally hides backend failures. Keep their cause visible
    // in this current-thread integration test without changing production logging.
    let _logs = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_test_writer()
            .with_max_level(tracing::Level::ERROR)
            .finish(),
    );
    use crate::plugins_installed::{
        auth::SyncDeviceUser, plugin_sync_protocol::periodic::Report,
        sync_device::reconcile_device_plugins,
    };
    use brz_redis::Redis;
    state.mysql.execute("CREATE TABLE api_keys (id BIGINT PRIMARY KEY,user_id BIGINT,key_hash VARCHAR(64),key_prefix VARCHAR(10),name VARCHAR(255),key_type VARCHAR(32),description TEXT,expires_at DATETIME,last_used_at DATETIME,is_active BOOLEAN,created_at DATETIME,updated_at DATETIME)",()).await.unwrap();
    state.mysql.execute("INSERT INTO api_keys (id,user_id,key_hash,key_type,is_active) VALUES (42,7,SHA2('wg-fixture',256),'personal',true),(43,7,SHA2('wg-other',256),'personal',true)",()).await.unwrap();
    state.mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.runtimeInstanceId','pinned') WHERE id=9001 AND user_id=7 AND kind='Device' AND namespace='default'",()).await.unwrap();
    state.redis.as_ref().unwrap().set("device:online:7:runtime-route",json!({
        "socket_id":"builtin-registration-socket","runtime_instance_id":"pinned","personal_key_id":42,
        "runtime_features":{"pluginSync":{"protocolVersion":2}}
    }).to_string()).await.unwrap();
    let actor = SyncDeviceUser {
        user_name: "list-fixture".into(),
        api_key: None,
        legacy_candidate: false,
    };
    let run = async |step: &str, report: Option<&Report>| {
        reconcile_device_plugins(state, &actor, Ok("runtime-route"), None, report)
            .await
            .unwrap_or_else(|error| panic!("{step}: {error:?}"))
    };
    let legacy = Report::default();
    // The unrelated installations are intentionally untracked. Their presence
    // must force a full snapshot before exercising the ordinary account.
    run("untracked installations", Some(&legacy)).await;
    assert_eq!(observed.lock().unwrap().len(), 1);
    observed.lock().unwrap().clear();
    let synthetic = "UPDATE kinds SET is_active=? WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default' AND name LIKE 'unrelated-%'";
    assert_eq!(
        state
            .mysql
            .execute(synthetic, (false,))
            .await
            .unwrap()
            .rows_affected,
        101
    );
    run("initial full snapshot", None).await;
    let revision = {
        let mut frames = observed.lock().unwrap();
        assert_eq!(frames.len(), 1);
        frames.pop().unwrap()["data"][0]["desired_revision"]
            .as_i64()
            .unwrap()
    };
    let mut current = Report {
        applied_revision: Some(revision.to_string()),
        healthy: Some("true".into()),
    };
    let metadata = async || {
        state.mysql.fetch_one::<_,_,String>("SELECT CAST(json AS CHAR CHARACTER SET utf8mb4) FROM kinds WHERE user_id=7 AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",()).await.unwrap()
    };
    let before = metadata().await;
    let keyed = async |key: &str, bare: bool| {
        let request_id = "1234abcd";
        let legacy_candidate = crate::plugins_installed::auth::legacy_timer_request(
            "device_id=runtime-route&reconcile=true",
            |name| match name {
                "accept" => Some(b"*/*"),
                "x-request-id" => Some(request_id.as_bytes()),
                "content-length" => Some(b"0"),
                "content-type" if !bare => Some(b"application/json"),
                _ => None,
            },
        );
        let actor = SyncDeviceUser {
            user_name: String::new(),
            api_key: Some(key.into()),
            legacy_candidate,
        };
        reconcile_device_plugins(state, &actor, Ok("runtime-route"), Some(request_id), None)
            .await
            .unwrap()
    };
    assert_eq!(keyed("wg-fixture", true).await["unchanged"], true);
    for report in [&legacy, &current] {
        let result = run("reuse complete ACK", Some(report)).await;
        assert_eq!(
            result["unchanged"], true,
            "a fully applied cloud snapshot can skip RPC"
        );
        assert_eq!(result["deviceId"], "cloud-fixture");
    }
    assert_eq!(
        metadata().await,
        before,
        "hits do not advance generation or metadata"
    );
    assert!(observed.lock().unwrap().is_empty());
    for (key, bare) in [("wg-fixture", false), ("wg-other", true)] {
        let result = keyed(key, bare).await;
        assert_ne!(result["unchanged"], true);
        assert_eq!(
            observed.lock().unwrap().len(),
            1,
            "active calls and other keys still reach the socket"
        );
        observed.lock().unwrap().clear();
    }
    current.healthy = Some("false".into());
    run("repair unhealthy device", Some(&current)).await;
    assert_eq!(
        observed.lock().unwrap().len(),
        1,
        "a local anomaly forces repair"
    );
    observed.lock().unwrap().clear();
    state.mysql.execute("UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.runtimeInstanceId') WHERE id=9001 AND user_id=7 AND kind='Device' AND namespace='default'",()).await.unwrap();
    state.mysql.execute(synthetic, (true,)).await.unwrap();
}
