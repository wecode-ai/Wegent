use super::*;
use crate::plugins_installed::auto_update::tests::{auto_installation, plugin_row, release_row};
use brz_json::OpaqueJson;
use brz_mysql::Json;

fn snapshot() -> Snapshot {
    let mut plugin = plugin_row(1);
    plugin.catalog_namespace = OFFICIAL_CATALOG.into();
    plugin.slug = builtin_plugin_names().first().unwrap().clone();
    plugin.name = plugin.slug.clone();
    plugin.owner_user_id = 0;
    Snapshot {
        plugins: vec![plugin],
        releases: BTreeMap::from([(12, release_row(12, 1))]),
        installations: BTreeMap::new(),
    }
}

#[test]
fn route_validation_counts_characters_without_changing_identity() {
    for (device_id, device_record_id, expected) in [
        ("云".repeat(86), 9001, true),
        ("云".repeat(255), 9001, true),
        ("云".repeat(256), 9001, false),
        (" ".into(), 9001, false),
        ("runtime-route".into(), 0, false),
    ] {
        assert_eq!(
            valid_device_target(&ReconcileRequest {
                device_id,
                device_record_id,
            }),
            expected
        );
    }
}

#[test]
fn default_installation_is_idempotent_and_preserves_user_preferences() {
    let mut state = snapshot();
    let (created, response) = plan(&state).unwrap();
    assert_eq!(response.created_count, 1);
    assert_eq!(
        created[0].document["spec"]["sourcePayload"]["builtinCloud"],
        true
    );
    let mut row = auto_installation(1);
    row.name = created[0].name.clone();
    let mut document = created[0].document.clone();
    document["spec"]["enabled"] = json!(false);
    document["spec"]["componentStates"] = json!({"mcp/search":false});
    row.json = Json(OpaqueJson::from_serializable(&document));
    state.installations.insert(row.name.clone(), row);
    assert!(
        plan(&state).unwrap().0.is_empty(),
        "a delivered default is not reinstalled"
    );
    document["spec"]["releaseId"] = json!(11);
    state.installations.values_mut().next().unwrap().json =
        Json(OpaqueJson::from_serializable(&document));
    let (updated, response) = plan(&state).unwrap();
    assert_eq!(response.updated_count, 1);
    assert_eq!(updated[0].document["spec"]["enabled"], false);
    assert_eq!(
        updated[0].document["spec"]["componentStates"],
        document["spec"]["componentStates"]
    );
    assert_eq!(updated[0].document["spec"]["writeRevision"], 2);
    for status in ["failed", "update_available", "unavailable", "not_installed"] {
        let row = state.installations.values_mut().next().unwrap();
        document["spec"]["installState"] = json!(status);
        row.json = Json(OpaqueJson::from_serializable(&document));
        let (changes, response) = plan(&state).unwrap();
        assert_eq!(
            response.updated_count, 1,
            "an active transient {status} must not become a permanent opt-out"
        );
        assert_eq!(changes[0].document["spec"]["enabled"], false);
    }
    for (active, status, policy) in [
        (false, "uninstalled", "auto"),
        (true, "uninstalled", "auto"),
        (true, "installed", "manual"),
    ] {
        let row = state.installations.values_mut().next().unwrap();
        row.is_active = active;
        document["spec"]["installState"] = json!(status);
        document["spec"]["updatePolicy"] = json!(policy);
        row.json = Json(OpaqueJson::from_serializable(&document));
        assert!(
            plan(&state).unwrap().0.is_empty(),
            "user intent must win: {active}/{status}/{policy}"
        );
    }
}

#[test]
fn defaults_require_the_exact_system_catalog_and_ready_release() {
    for variant in ["owner", "namespace", "slug", "scan", "release-owner"] {
        let mut state = snapshot();
        match variant {
            "owner" => state.plugins[0].owner_user_id = 7,
            "namespace" => state.plugins[0].catalog_namespace = "personal/7".into(),
            "slug" => state.plugins[0].slug = "same-display-name".into(),
            "scan" => state.releases.get_mut(&12).unwrap().scan_status = "failed".into(),
            _ => state.releases.get_mut(&12).unwrap().plugin_id = 2,
        }
        assert!(plan(&state).unwrap().0.is_empty(), "must reject {variant}");
    }
}

#[tokio::test(start_paused = true)]
async fn reconcile_releases_only_completed_transactions_with_confirmed_rollback() {
    let database_error = || brz_mysql::MysqlError::Database {
        code: Some(1213),
        sql_state: Some("40001".into()),
        message: "fixture transaction conflict".into(),
    };
    assert!(can_release_reconcile_lease::<()>(&Ok(Ok(())), false));
    assert!(can_release_reconcile_lease::<()>(
        &Ok(Err(database_error())),
        true
    ));
    assert!(!can_release_reconcile_lease::<()>(
        &Ok(Err(database_error())),
        false
    ));
    assert!(!can_release_reconcile_lease::<()>(
        &Ok(Err(brz_mysql::MysqlError::TransactionRollback {
            operation: Box::new(database_error()),
            rollback: Box::new(database_error()),
        })),
        true
    ));
    assert!(!can_release_reconcile_lease::<()>(
        &Ok(Err(brz_mysql::MysqlError::QueryTimedOut)),
        true
    ));
    let elapsed = tokio::time::timeout(
        std::time::Duration::from_millis(1),
        std::future::pending::<()>(),
    )
    .await
    .unwrap_err();
    assert!(!can_release_reconcile_lease::<()>(&Err(elapsed), true));
}

#[tokio::test]
async fn hidden_cloud_installs_use_one_query_for_marked_batches() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
    for count in [1, 20, 100] {
        let fixture = MysqlRows::start_results(|sql| {
            assert!(sql.contains("catalog_namespace='wework-official'"));
            (vec![("id", Cell::I64(1))], vec![vec![("id", Cell::I64(1))]])
        })
        .await;
        let documents: Vec<_> = (1..=count).map(|id| (id,json!({"spec":{"pluginId":if id%2==1 {1}else{2},"sourcePayload":{"builtinCloud":true}}}))).collect();
        let marked = documents
            .iter()
            .filter_map(|(id, document)| marked_value(*id, document))
            .collect();
        let hidden = hidden_installations(&mut &fixture.mysql, false, marked)
            .await
            .unwrap();
        assert_eq!(hidden.len(), (count as usize).div_ceil(2));
        assert_eq!(fixture.queries().len(), 1);
    }
}

/// Invoked by the existing auto_update_mysql_tests CI selection.
pub(crate) async fn mysql_contract() {
    use brz_redis::{RedisService, RedisServiceOptions};
    use std::time::Duration;
    let redis_address = std::env::var("WEGENT_TEST_REDIS_ADDRESS").expect("local Redis fixture");
    assert!(redis_address.starts_with("127.0.0.1:"));
    let redis = RedisService::noshard_with_options(
        redis_address.clone(),
        [redis_address],
        RedisServiceOptions::default().with_timeout(Duration::from_secs(5)),
    )
    .await
    .unwrap();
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
        let created = reconcile(&mysql,Some(&redis),7,"runtime-route",9001).await.unwrap();
        assert_eq!(created.created_count,1);
        assert_eq!(reconcile(&mysql,Some(&redis),7,"runtime-route",9001).await.unwrap().created_count,0);
        let (desktop,_) = super::super::desired_capabilities::build_local_plugins(&mut &mysql,7).await.unwrap();
        assert!(desktop["plugins"].as_array().unwrap().is_empty(),"cloud defaults do not create a second desktop installation");
        for count in [0,1,100] {
            if count>0 {
                let values: Vec<_> = (0..count).map(|index| format!("(7,'InstalledPlugin','unrelated-{count}-{index}','default',JSON_OBJECT(),true)")).collect();
                mysql.execute(format!("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active) VALUES {}",values.join(",")),()).await.unwrap();
            }
            let observed = crate::plugins_installed::test_support::ObservedMysql::new(mysql.clone());
            let unchanged = reconcile(&observed,Some(&redis),7,"runtime-route",9001).await.unwrap();
            assert_eq!(unchanged.created_count+unchanged.updated_count,0);
            assert_eq!(observed.take_reads().len(),4,"no-op query count is independent of unrelated account installations");
        }
        let snapshot = load_snapshot(&mut &mysql,7).await.unwrap();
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
        let migration: Value = serde_json::from_str(include_str!("../../../../migrations/revisions/d2b9e7c4a6f1.json")).unwrap();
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
        let stale = plan(&load_snapshot(&mut &mysql,7).await.unwrap()).unwrap().0;
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.writeRevision',99) WHERE id=?",(installed_id,)).await.unwrap();
        let rejected = mysql.with_transaction(async |tx| write_mutations(tx,7,&stale).await).await;
        assert!(rejected.is_err(),"the batched CAS rejects a changed installation fence");
        let (first,second) = tokio::join!(reconcile(&mysql,Some(&redis),7,"runtime-route",9001),reconcile(&mysql,Some(&redis),7,"runtime-route",9001));
        assert_eq!(first.unwrap().updated_count+second.unwrap().updated_count,1);
        let snapshot = load_snapshot(&mut &mysql,7).await.unwrap();
        let document = snapshot.installations.values().next().unwrap().json.0.to_value();
        assert_eq!(document["spec"]["enabled"],false);
        assert_eq!(document["spec"]["componentStates"],json!({"mcp/search":false}));
        assert_eq!(document["spec"]["sourcePayload"]["builtinCloud"],true);
        assert_eq!(document["spec"]["releaseId"],9002);
        mysql.execute("UPDATE kinds SET is_active=false,json=JSON_SET(json,'$.spec.installState','uninstalled') WHERE id=?",(installed_id,)).await.unwrap();
        let skipped = reconcile(&mysql,Some(&redis),7,"runtime-route",9001).await.unwrap();
        assert_eq!(skipped.created_count+skipped.updated_count,0,"registration must preserve uninstall intent");
        large_batch_documents_preserve_json_and_fences(&mysql).await;
        account_history_index_contract(&mysql).await;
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
    )
    .await
    .unwrap();
    assert_eq!(
        pending, 1,
        "desktop pending writes retain the non-system marked installation only"
    );
    let ack = SyncResult::from_ack(
        "app-record-8999",
        &json!({"success":true,"scope":"all","plugins":[{"id":builtin_id,"status":"ok"}]}),
    );
    record_device_sync_result_for_installs(&mut &*mysql, 7, &ack, None, Some(&ids))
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
    let (rpc, observed) = binding_contract_rpc(redis).await;
    state.socketio_rpc = Some(rpc);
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

async fn account_history_index_contract(mysql: &brz_mysql::MysqlService) {
    let schema: Value =
        serde_json::from_str(include_str!("../../../../migrations/schema.json")).unwrap();
    let kinds = schema["tables"]
        .as_array()
        .unwrap()
        .iter()
        .find(|table| table["table"] == "kinds")
        .unwrap();
    for statement in kinds["statements"]
        .as_array()
        .unwrap()
        .iter()
        .skip(1)
        .filter_map(Value::as_str)
    {
        if !statement.contains("idx_kinds_name_kind_ns_active")
            && !statement.contains("idx_kinds_user_kind_ns_name")
        {
            mysql.execute(statement, ()).await.unwrap();
        }
    }
    let names: Vec<_> = builtin_plugin_names().iter().cloned().collect();
    let mut values = Vec::new();
    for owner in 100..300 {
        for name in &names {
            let name = super::super::auto_update::kind_name(OFFICIAL_CATALOG, name);
            values.push(format!(
                "({owner},'InstalledPlugin','{name}','default',JSON_OBJECT(),false)"
            ));
        }
    }
    for index in 0..2000 {
        values.push(format!(
            "(7,'InstalledPlugin','index-unrelated-{index}','default',JSON_OBJECT(),true)"
        ));
    }
    mysql
        .execute(
            format!(
                "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active) VALUES {}",
                values.join(",")
            ),
            (),
        )
        .await
        .unwrap();
    let migration: Value = serde_json::from_str(include_str!(
        "../../../../migrations/revisions/e4b7c2d9f610.json"
    ))
    .unwrap();
    mysql
        .execute(migration["upgrade"][0]["sql"][0].as_str().unwrap(), ())
        .await
        .unwrap();
    let observed = crate::plugins_installed::test_support::ObservedMysql::new(mysql.clone());
    load_snapshot(&mut &observed, 7).await.unwrap();
    let sql = observed
        .take_reads()
        .into_iter()
        .find(|(sql, _)| sql.contains("kind='InstalledPlugin'"))
        .unwrap()
        .0;
    let args = std::iter::once(Int(7))
        .chain(
            names
                .iter()
                .map(|name| Str(super::super::auto_update::kind_name(OFFICIAL_CATALOG, name))),
        )
        .collect::<Vec<_>>();
    let explain: String = mysql
        .fetch_one(format!("EXPLAIN FORMAT=JSON {sql}"), args)
        .await
        .unwrap();
    let explain: Value = serde_json::from_str(&explain).unwrap();
    let table = &explain["query_block"]["table"];
    assert_eq!(
        table["key"], "idx_kinds_user_kind_ns_name",
        "history uses the shipped account/name index"
    );
    assert!(
        table["rows_examined_per_scan"].as_u64().unwrap() <= names.len() as u64,
        "unrelated accounts and account installations cannot amplify examined rows: {explain}"
    );
    let before:i64=mysql.fetch_one("SELECT COUNT(*) FROM kinds WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default' AND is_active=false",()).await.unwrap();
    assert!(
        before > 0,
        "retained inactive uninstall intent is part of the indexed history"
    );
    mysql
        .execute(migration["downgrade"][0]["sql"][0].as_str().unwrap(), ())
        .await
        .unwrap();
    let absent:i64=mysql.fetch_one("SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='kinds' AND index_name='idx_kinds_user_kind_ns_name'",()).await.unwrap();
    assert_eq!(absent, 0, "the real rollback removes only the new index");
    let after:i64=mysql.fetch_one("SELECT COUNT(*) FROM kinds WHERE user_id=7 AND kind='InstalledPlugin' AND namespace='default' AND is_active=false",()).await.unwrap();
    assert_eq!(after, before, "rollback preserves all uninstall intent");
    mysql
        .execute(migration["upgrade"][0]["sql"][0].as_str().unwrap(), ())
        .await
        .unwrap();
}

async fn binding_contract_rpc(
    redis: &brz_redis::RedisService,
) -> (
    std::sync::Arc<crate::socketio_rpc::SocketIoRpc>,
    std::sync::Arc<std::sync::Mutex<Vec<Value>>>,
) {
    use brz_redis::Redis;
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
        let mut ack=json!({"success":true,"scope":"all","plugins":plugins});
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
    (rpc, observed)
}

fn fixture_plugin_state(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
) -> PluginState {
    PluginState {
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
    }
}

async fn registration_binding_change(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
    installed_id: i64,
) {
    use crate::plugins_installed::registration_sync::{CapabilityDispatch, DispatchOutcome};
    use brz_redis::Redis;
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
            cloud_key,
            json!({"socket_id":"builtin-registration-socket"}).to_string(),
        )
        .await
        .unwrap();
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
    let (rpc, observed) = binding_contract_rpc(redis).await;
    state.socketio_rpc = Some(rpc);
    for versioned in [false, true] {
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
        super::super::write_coordination::plugin_write_error_code(&error),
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

#[test]
fn adoption_marks_manual_and_unknown_policies_without_changing_the_selected_release() {
    for policy in [json!("manual"), json!("unknown"), Value::Null] {
        let mut state = snapshot();
        let mut row = auto_installation(1);
        row.name = super::super::auto_update::kind_name(OFFICIAL_CATALOG, &state.plugins[0].slug);
        let mut original = row.json.0.to_value();
        original["spec"]["updatePolicy"] = policy;
        row.json = Json(OpaqueJson::from_serializable(&original));
        state.installations.insert(row.name.clone(), row);
        let (changes, _) = plan(&state).unwrap();
        assert_eq!(changes.len(), 1, "an unmarked official default is adopted");
        let document = &changes[0].document;
        assert_eq!(document["spec"]["releaseId"], original["spec"]["releaseId"]);
        assert_eq!(document["spec"]["enabled"], false);
        assert_eq!(
            document["spec"]["updatePolicy"],
            original["spec"]["updatePolicy"]
        );
        assert_eq!(document["spec"]["sourcePayload"]["builtinCloud"], true);
    }
}
