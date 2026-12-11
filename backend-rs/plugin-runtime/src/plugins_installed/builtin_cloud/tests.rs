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
        history: history_cache::History {
            rows: vec![],
            stamp: Default::default(),
            ids: Default::default(),
        },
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
    for (policy, release) in [("auto", 12), ("manual", 12), ("manual", 11)] {
        document["spec"]["updatePolicy"] = json!(policy);
        document["spec"]["releaseId"] = json!(release);
        document["spec"]["installState"] = json!("failed");
        state.installations.values_mut().next().unwrap().json =
            Json(OpaqueJson::from_serializable(&document));
        let (retry, response) = plan(&state).unwrap();
        assert_eq!(response.updated_count, 1);
        assert_eq!(retry[0].document["spec"]["releaseId"], release);
        assert_eq!(retry[0].document["spec"]["updatePolicy"], policy);
        assert_eq!(retry[0].document["spec"]["enabled"], false);
        assert_eq!(
            retry[0].document["spec"]["componentStates"],
            document["spec"]["componentStates"]
        );
        assert_eq!(retry[0].document["spec"]["installState"], "installed");
        assert_eq!(retry[0].document["status"]["state"], "PendingSync");
        state.installations.values_mut().next().unwrap().json =
            Json(OpaqueJson::from_serializable(&retry[0].document));
        assert!(
            plan(&state).unwrap().0.is_empty(),
            "a recovered selected release is idempotent"
        );
    }
    document["spec"]["installState"] = json!("installed");
    document["spec"]["updatePolicy"] = json!("auto");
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

fn legacy_history(name: &str) -> (InstalledKindRow, InstalledKindRow, Value) {
    let mut catalog = auto_installation(1);
    catalog.id = 7001;
    catalog.user_id = 0;
    catalog.kind = "PluginMarketplaceItem".into();
    catalog.name = legacy::kind_name(name);
    catalog.namespace = "default".into();
    catalog.is_active = false;
    catalog.json = Json(OpaqueJson::from_serializable(json!({"spec":{"name":name}})));
    let document = json!({
        "metadata":{"name":legacy::kind_name(name),"namespace":"default"},
        "spec":{
            "source":{"type":"marketplace","providerKey":"wegent-marketplace","pluginKey":name,"catalogItemId":"7001","marketplace":"wegent"},
            "installState":"installed","enabled":false,"componentStates":{"mcp/search":false},
            "version":"0.0.1","packageRef":{"storageKey":"owned-legacy-package","checksum":"sha256:old"}
        }
    });
    let mut row = auto_installation(1);
    row.id = 7002;
    row.user_id = 7;
    row.name = legacy::kind_name(name);
    row.json = Json(OpaqueJson::from_serializable(&document));
    (catalog, row, document)
}

#[test]
fn legacy_default_history_preserves_opt_out_and_manual_packages_by_system_identity() {
    for active in [false, true] {
        let mut state = snapshot();
        let (catalog, mut row, mut document) = legacy_history(&state.plugins[0].slug);
        row.is_active = active;
        if !active {
            document["spec"]["installState"] = json!("uninstalled");
            row.json = Json(OpaqueJson::from_serializable(&document));
        }
        state.installations =
            legacy::installations(&state.plugins, vec![catalog, row], &BTreeSet::new());
        let (changes, response) = plan(&state).unwrap();
        assert!(changes.is_empty());
        assert_eq!(response.created_count + response.updated_count, 0);
        let retained = state.installations.values().next().unwrap();
        assert_eq!(retained.is_active, active);
        assert_eq!(retained.json.0.to_value(), document);
        assert!(document["spec"]["sourcePayload"]["builtinCloud"].is_null());
    }
    for variant in ["owner", "provider", "catalog", "key", "modern-id"] {
        let mut state = snapshot();
        let (mut catalog, mut row, mut document) = legacy_history(&state.plugins[0].slug);
        match variant {
            "owner" => catalog.user_id = 8,
            "provider" => document["spec"]["source"]["providerKey"] = json!("codex-local"),
            "catalog" => document["spec"]["source"]["catalogItemId"] = json!("9999"),
            "key" => document["spec"]["source"]["pluginKey"] = json!("personal-other-key"),
            _ => document["spec"]["pluginId"] = json!(88),
        }
        row.json = Json(OpaqueJson::from_serializable(&document));
        state.installations =
            legacy::installations(&state.plugins, vec![catalog, row], &BTreeSet::new());
        assert_eq!(
            plan(&state).unwrap().1.created_count,
            1,
            "unrelated {variant} must remain independent"
        );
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

mod cache;
mod history;
mod mysql;
pub(crate) use mysql::mysql_contract;

#[test]
fn adoption_marks_manual_and_unknown_policies_without_changing_the_selected_release() {
    for (policy, stored_legacy) in [json!("manual"), json!("unknown"), Value::Null]
        .into_iter()
        .flat_map(|policy| [(policy.clone(), false), (policy, true)])
    {
        let mut state = snapshot();
        let mut row = auto_installation(1);
        row.name = if stored_legacy {
            legacy::kind_name(&state.plugins[0].slug)
        } else {
            super::super::auto_update::kind_name(OFFICIAL_CATALOG, &state.plugins[0].slug)
        };
        let stored_name = row.name.clone();
        let mut original = row.json.0.to_value();
        original["spec"]["updatePolicy"] = policy;
        row.json = Json(OpaqueJson::from_serializable(&original));
        state.installations = legacy::installations(&state.plugins, vec![row], &BTreeSet::new());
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
        assert_eq!(changes[0].name, stored_name);
        assert_eq!(document["metadata"]["name"], stored_name);
    }
}
