// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::super::super::{persist_provider, provider_generation, read_catalog, AcpProvider};
use super::*;

fn isolated_home() -> crate::test_env::ScalarEnv {
    crate::test_env::ScalarEnv::set("HOME", std::env::var_os("WEGENT_EXECUTOR_HOME").unwrap())
}

// Exclude SQLite's implicit indexes and FTS shadow tables.
fn assert_existing_schema() {
    let db = provider_db().unwrap();
    let names = db
        .prepare(
            "SELECT name FROM sqlite_schema WHERE sql IS NOT NULL
             AND type IN ('table', 'index', 'view', 'trigger')
             AND tbl_name NOT IN (SELECT name FROM pragma_table_list WHERE type='shadow')
             ORDER BY name",
        )
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        names,
        [
            "provider_approval_capabilities",
            "provider_model_revision",
            "provider_model_revision_delete",
            "provider_model_revision_insert",
            "provider_model_revision_update",
            "provider_model_search",
            "provider_model_search_keys",
            "provider_model_search_remove",
            "provider_models",
            "provider_models_default",
            "provider_models_id",
            "provider_models_label",
            "provider_models_pinned",
            "providers",
        ]
    );
}

fn assert_choice(enabled: bool, generation: &str, version: i64) {
    assert_eq!(
        current_versions().unwrap(),
        (Some(generation.to_owned()), enabled, version)
    );
    let (providers, _) = read_catalog(false, false).unwrap();
    let app = providers.iter().find(|p| p["id"] == ID).unwrap();
    assert_eq!(app["available"], true);
    assert_eq!(app["use_for_new_chats"], enabled);
    let account = AcpProvider::antigravity();
    let (target, _, _) = turn::resolve(&account.id, &account.revision()).unwrap();
    assert_eq!(target.id, if enabled { ID } else { &account.id });
    #[cfg(target_os = "macos")]
    {
        let handler = crate::runtime_work::handler::RuntimeWorkRpcHandler::new("device", "unused");
        let fixed = if enabled {
            account
        } else {
            AcpProvider::antigravity_app()
        };
        let mut payload = serde_json::json!({"providerInstanceId": fixed.id});
        let resolve = |payload: &serde_json::Value| {
            handler.resolve_new_task_provider("acp", payload, &Default::default())
        };
        assert!(matches!(resolve(&payload), Err(e) if e.code == "provider_binding_changed"));
        payload["origin"] = serde_json::json!({"type": "issue_dispatch"});
        assert_eq!(
            resolve(&payload).unwrap().unwrap(),
            (fixed.id.clone(), fixed.revision())
        );
    }
}

#[test]
fn billing_preserves_the_existing_schema_and_open_model_page() {
    crate::test_env::run_with_executor_home(async {
        let _home = isolated_home();
        let mut discovery = Discovery::available_for_test();
        persist_provider(&AcpProvider::antigravity(), &discovery, None).unwrap();
        discovery.provider_model_aliases = vec!["alias".into()];
        discovery.models = (0..=model_index::PAGE_SIZE)
            .map(|n| {
                let mut model = discovery.models[0].clone();
                model.id = format!("example-{n}");
                model.is_default = n == 0;
                model
            })
            .collect();
        discovery.app_key_read = Some(ReadVersion::observe(false).unwrap());
        persist_provider(&AcpProvider::antigravity_app(), &discovery, None).unwrap();
        assert_existing_schema();
        let (generation, enabled, mut version) = current_versions().unwrap();
        let generation = generation.unwrap();
        assert!(enabled);
        let snapshot: String = provider_db()
            .unwrap()
            .query_row("SELECT snapshot FROM providers WHERE id=?1", [ID], |row| {
                row.get(0)
            })
            .unwrap();
        let snapshot: serde_json::Value = serde_json::from_str(&snapshot).unwrap();
        if let Some(models) = snapshot.get("models") {
            assert!(models.as_array().unwrap().is_empty());
        }
        let page = model_index::search_page("example", Some(ID), None).unwrap();
        let cursor = page.next_cursor.unwrap();
        let next = || {
            model_index::search_page("example", Some(ID), Some(&cursor))
                .unwrap()
                .models
        };
        let tail = next();
        assert_eq!(tail.len(), 1);
        let (_, catalog) = read_catalog(true, true).unwrap();
        let models: Vec<_> = catalog
            .into_iter()
            .filter(|m| m["provider_instance_id"] == ID)
            .collect();
        assert_eq!(
            models[0]["provider_model_aliases"],
            serde_json::json!(["alias"])
        );
        assert_eq!(models, [page.models, tail.clone()].concat());

        let verified = |v| Some((generation.clone(), v, ReadVersion::observe(false).unwrap()));
        let stale = verified(version);
        for _ in 0..2 {
            persist_billing(None).unwrap();
            version += 1;
            assert!(
                matches!(persist_billing(stale.clone()), Err(e) if e.code == "acp_provider_update_conflict")
            );
            assert_choice(false, &generation, version);
            assert_eq!(next(), tail);
            persist_billing(verified(version)).unwrap();
            version += 1;
            persist_billing(verified(version)).unwrap();
            assert_choice(true, &generation, version);
            assert_eq!(next(), tail);
        }
        assert_existing_schema();
    });
}

#[test]
fn beta_subscription_is_read_without_migration_and_keeps_its_version() {
    crate::test_env::run_with_executor_home(async {
        let _home = isolated_home();
        let mut discovery = Discovery::available_for_test();
        persist_provider(&AcpProvider::antigravity(), &discovery, None).unwrap();
        discovery.app_key_read = Some(ReadVersion::observe(false).unwrap());
        persist_provider(&AcpProvider::antigravity_app(), &discovery, None).unwrap();
        let db = provider_db().unwrap();
        // The beta stored a full discovery snapshot and no preference in config.
        db.execute(
            "UPDATE providers SET config=?2, snapshot=?3 WHERE id=?1",
            rusqlite::params![
                ID,
                serde_json::json!({"id":ID, "kind":ID, "label":LABEL,
                    "executable":"agy", "args":["acp"]})
                .to_string(),
                serde_json::to_string(&discovery).unwrap()
            ],
        )
        .unwrap();
        db.execute_batch("CREATE TABLE antigravity_billing (
            id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
            enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), version INTEGER NOT NULL CHECK(version > 0))").unwrap();
        db.execute("INSERT INTO antigravity_billing VALUES (?1,0,7)", [ID])
            .unwrap();
        db.execute(
            "UPDATE antigravity_billing SET version='broken' WHERE id=?1",
            [ID],
        )
        .unwrap();
        assert!(matches!(turn::selection(&db), Err(e) if e.code == "invalid_billing"));
        let (providers, models) = read_catalog(true, true).unwrap();
        assert!(providers
            .iter()
            .any(|p| p["id"] == ID && p["error"] == "invalid_billing"));
        assert_eq!(models.len(), 1);
        assert_eq!(
            models[0]["provider_instance_id"],
            AcpProvider::antigravity().id
        );
        db.execute("UPDATE antigravity_billing SET version=7 WHERE id=?1", [ID])
            .unwrap();
        let version = |pragma| {
            db.query_row(pragma, [], |row| row.get::<_, i64>(0))
                .unwrap()
        };
        let data = version("PRAGMA data_version");
        let schema = version("PRAGMA schema_version");
        let generation = provider_generation(ID).unwrap().unwrap();
        assert_choice(false, &generation, 7);
        persist_billing(None).unwrap();
        assert_eq!(version("PRAGMA data_version"), data);
        persist_billing(Some((
            generation.clone(),
            7,
            ReadVersion::observe(false).unwrap(),
        )))
        .unwrap();
        assert_choice(true, &generation, 8);
        let compact: bool = db
            .query_row(
                "SELECT json_array_length(snapshot, '$.models')=0 FROM providers WHERE id=?1",
                [ID],
                |r| r.get(0),
            )
            .unwrap();
        assert!(compact);
        assert!(read_catalog(false, true)
            .unwrap()
            .1
            .iter()
            .any(|model| model["provider_instance_id"] == ID && model["model_id"] == "test-model"));
        persist_billing(None).unwrap();
        assert_choice(false, &generation, 9);
        assert_eq!(version("PRAGMA schema_version"), schema);
        let beta: (bool, i64) = db
            .query_row(
                "SELECT enabled, version FROM antigravity_billing WHERE id=?1",
                [ID],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(beta, (false, 7));
        for invalid in [
            r#"{"billing":{"enabled":false,"version":9},"billing":{"enabled":true,"version":9}}"#,
            r#"{"billing":{"enabled":false,"enabled":true,"version":9}}"#,
            r#"{"billing":[true,9]}"#,
        ] {
            let tx = db.unchecked_transaction().unwrap();
            tx.execute("UPDATE providers SET config=?2 WHERE id=?1", [ID, invalid])
                .unwrap();
            assert!(matches!(turn::selection(&tx), Err(e) if e.code == "invalid_billing"));
            assert!(
                matches!(write_billing(&tx, false, None), Err(e) if e.code == "invalid_billing")
            );
            tx.rollback().unwrap();
        }
        db.execute(
            "UPDATE providers SET config=json_set(config,'$.billing',null) WHERE id=?1",
            [ID],
        )
        .unwrap();
        assert!(turn::selection(&db).is_err());
        let (providers, models) = read_catalog(true, true).unwrap();
        let broken = providers.iter().find(|p| p["id"] == ID).unwrap();
        assert_eq!(broken["available"], false);
        assert_eq!(broken["error"], "invalid_billing");
        assert_eq!(broken["executable"], "agy");
        assert_eq!(models.len(), 1);
        let account = AcpProvider::antigravity();
        assert_eq!(models[0]["provider_instance_id"], account.id);
        assert!(model_index::pinned_model(ID, "test-model")
            .unwrap()
            .is_none());
        let snapshot: String = db
            .query_row(
                "SELECT snapshot FROM providers WHERE id=?1",
                [&account.id],
                |r| r.get(0),
            )
            .unwrap();
        let legacy: Discovery = serde_json::from_str(&snapshot).unwrap();
        assert_eq!(account.public_models(&legacy).collect::<Vec<_>>(), models);
        #[cfg(target_os = "macos")]
        {
            let handler =
                crate::runtime_work::handler::RuntimeWorkRpcHandler::new("device", "unused");
            let subscription = handler
                .live_acp_sessions
                .acquire(&account.id, &account.revision());
            let remove = |generation: &str| {
                handler.dispatch_method(
                    "runtime.runner.acp_provider.remove",
                    serde_json::json!({"id":ID, "expectedGeneration":generation}),
                )
            };
            let mut previous = String::new();
            for corrupt_config in [false, true] {
                if corrupt_config {
                    persist_provider(&AcpProvider::antigravity_app(), &discovery, None).unwrap();
                    // A replacement connection can have the same billing mode as the old one.
                    for stale in [serde_json::json!(previous), serde_json::Value::Null] {
                        let result = handler
                            .dispatch_method(
                                "runtime.runner.acp_provider.save",
                                serde_json::json!({"id":ID,"kind":ID,"executable":"agy",
                                "expectedAppKey": true, "expectedGeneration": stale}),
                            )
                            .await;
                        assert!(
                            matches!(result, Err(e) if e.code == "acp_provider_update_conflict")
                        );
                    }
                    db.execute("UPDATE providers SET config='invalid' WHERE id=?1", [ID])
                        .unwrap();
                }
                let active = handler.live_acp_sessions.acquire(ID, "configured");
                assert!(turn::resolve(&account.id, &account.revision()).is_err());
                let (catalog, _) = read_catalog(true, false).unwrap();
                let entry = catalog.iter().find(|p| p["id"] == ID).unwrap();
                let generation = entry["connection_generation"].as_str().unwrap();
                if !previous.is_empty() {
                    assert!(
                        matches!(remove(&previous).await, Err(e) if e.code == "acp_provider_update_conflict")
                    );
                    assert!(!*active.revocation().borrow());
                }
                assert!(remove("").await.is_err());
                assert_eq!(remove(generation).await.unwrap()["removed"], true);
                previous = generation.to_owned();
                assert!(*active.revocation().borrow());
                assert!(!*subscription.revocation().borrow());
                assert_eq!(remove(generation).await.unwrap()["removed"], false);
                assert_eq!(
                    turn::resolve(&account.id, &account.revision())
                        .unwrap()
                        .0
                        .id,
                    account.id
                );
                assert_eq!(read_catalog(false, true).unwrap().1, models);
            }
        }
    });
}

#[test]
fn invalid_index_payload_only_disables_its_provider() {
    crate::test_env::run_with_executor_home(async {
        let _home = isolated_home();
        let mut broken = AcpProvider::antigravity_app();
        let healthy = AcpProvider::antigravity();
        let mut available = Discovery::available_for_test();
        persist_provider(&healthy, &available, None).unwrap();
        available.models.push(super::super::super::ProviderModel {
            id: "other".into(),
            is_default: false,
            ..available.models[0].clone()
        });
        available.app_key_read = Some(ReadVersion::observe(false).unwrap());
        persist_provider(&broken, &available, None).unwrap();
        assert!(model_index::default_model(None).unwrap().is_none());
        assert_eq!(
            model_index::default_model(Some(&broken.id))
                .unwrap()
                .unwrap()["model_id"],
            "test-model"
        );
        let mut missing_id = model_index::default_model(Some(&broken.id))
            .unwrap()
            .unwrap();
        missing_id.as_object_mut().unwrap().remove("model_id");
        let missing_id = missing_id.to_string();
        for invalid in [
            "invalid",
            r#"{"provider_instance_id":"other"}"#,
            &missing_id,
        ] {
            provider_db()
                .unwrap()
                .execute(
                    "UPDATE provider_models SET payload=?1 WHERE provider_id=?2 AND ordinal=0",
                    rusqlite::params![invalid, broken.id],
                )
                .unwrap();
            for query in ["test-model", "est-mod"] {
                let page = model_index::search_page(query, None, None).unwrap();
                assert_eq!(page.models.len(), 1);
                assert_eq!(page.models[0]["provider_instance_id"], healthy.id);
                assert_eq!(model_index::search(query, None).unwrap(), page.models);
                assert!(model_index::search(query, Some(&broken.id))
                    .unwrap()
                    .is_empty());
            }
            assert!(model_index::default_model(Some(&broken.id))
                .unwrap()
                .is_none());
            let (instances, models) = read_catalog(false, true).unwrap();
            assert_eq!(models.len(), 1);
            assert_eq!(models[0]["provider_instance_id"], healthy.id);
            assert!(instances.iter().any(|p| p["id"] == broken.id
                && p["available"] == false
                && p["error"] == "invalid_provider_snapshot"));
            assert_eq!(read_catalog(false, false).unwrap().0, instances);
            assert!(model_index::pinned_model(ID, "other").unwrap().is_none());
            persist_billing(None).unwrap();
            let (generation, enabled, version) = current_versions().unwrap();
            assert!(!enabled);
            let generation = generation.unwrap();
            let rejected = persist_billing(Some((
                generation.clone(),
                version,
                ReadVersion::observe(false).unwrap(),
            )));
            assert!(matches!(rejected, Err(e) if e.code=="acp_provider_update_conflict"));
            available.app_key_read = Some(ReadVersion::observe(false).unwrap());
            broken.billing_version = version;
            persist_provider(&broken, &available, Some(&generation)).unwrap();
            assert!(model_index::pinned_model(ID, "other").unwrap().is_some());
            let (next, _, v) = current_versions().unwrap();
            persist_billing(Some((
                next.unwrap(),
                v,
                ReadVersion::observe(false).unwrap(),
            )))
            .unwrap();
        }
    });
}

#[cfg(target_os = "macos")]
#[test]
fn billing_paths_are_independent_during_inventory_and_refresh() {
    use super::super::super::{add_managed_installation, picker_inventory, provider_db_path};
    crate::test_env::run_with_executor_home(async {
        let _home = isolated_home();
        let mut sub = AcpProvider::antigravity();
        sub.executable = provider_db_path()
            .with_extension("missing")
            .display()
            .to_string();
        let mut app = AcpProvider::antigravity_app();
        app.executable = std::env::current_exe().unwrap().display().to_string();
        let mut discovery = Discovery::available_for_test();
        persist_provider(&sub, &discovery, None).unwrap();
        discovery.app_key_read = Some(ReadVersion::observe(false).unwrap());
        persist_provider(&app, &discovery, None).unwrap();
        let rows = picker_inventory().unwrap();
        let row = |id: &str| rows.iter().find(|row| row["id"] == id).unwrap();
        assert_eq!(row(&app.id)["installed"], true);
        assert_eq!(row(&sub.id)["managed_model_available"], false);
        let mut flags = serde_json::json!({});
        add_managed_installation(&mut flags).unwrap();
        assert_eq!(flags[&app.id], true);
        assert_eq!(flags[&sub.id], false);
        provider_db()
            .unwrap()
            .execute(
                "UPDATE providers SET config='invalid' WHERE id=?1",
                [&app.id],
            )
            .unwrap();
        let mut partial = serde_json::json!({});
        assert!(add_managed_installation(&mut partial).is_err());
        assert_eq!(partial[&sub.id], false);
        assert!(partial.get(&app.id).is_none());
    });
}
