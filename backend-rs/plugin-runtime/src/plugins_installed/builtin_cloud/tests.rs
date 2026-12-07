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

#[tokio::test]
async fn hidden_cloud_installs_require_authoritative_ownership_with_constant_queries() {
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
        assert!(
            !hidden.contains(&2),
            "a forged marker on another publisher cannot hide it"
        );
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
        mysql.execute("CREATE UNIQUE INDEX builtin_devices_by_name ON kinds(user_id,kind(32),name(128),namespace(32))",()).await.unwrap();
        let device_values: Vec<_> = (0..100).map(|index|format!("(7,'Device','unrelated-device-{index}','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','local')),true)")).collect();
        mysql.execute(format!("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active) VALUES {}",device_values.join(",")),()).await.unwrap();
        let explain: String = mysql.fetch_one("EXPLAIN FORMAT=JSON SELECT json FROM kinds WHERE user_id=7 AND kind='Device' AND namespace='default' AND name='cloud-fixture' AND is_active=true LIMIT 1",()).await.unwrap();
        let explain: Value = serde_json::from_str(&explain).unwrap();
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
    }).await;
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
