use super::*;
use std::fs;

#[test]
fn imports_only_project_fields_and_durable_operations_once() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("legacy.json");
    let oplog = directory.path().join("legacy.jsonl");
    let state = directory.path().join("project-state.json");
    let legacy_json = json!({
        "electron-saved-workspace-roots": ["/legacy"],
        "electron-workspace-root-labels": {"/legacy": "Legacy"},
        "unrelatedSetting": "must stay in the original file",
    });
    fs::write(&legacy, legacy_json.to_string()).unwrap();
    let operation = CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_RENAME.into(),
        workspace_path: "/legacy".into(),
        label: Some("Pending rename".into()),
        ..Default::default()
    };
    let operation_bytes = serde_json::to_string(&operation).unwrap();
    fs::write(&oplog, &operation_bytes).unwrap();

    let import = || project_state_store::import_legacy(&legacy, &oplog);
    let (imported, version) = project_state_store::read_or_import(&state, import).unwrap();
    assert_eq!(
        imported["electron-workspace-root-labels"]["/legacy"],
        "Pending rename"
    );
    assert!(!imported.contains_key("unrelatedSetting"));
    assert_eq!(project_state_store::version(&state), Some(version));
    project_state_store::update_at(
        &state,
        None,
        || panic!("Legacy state was already imported"),
        |payload| {
            payload.insert(PROJECT_ORDER_KEY.into(), json!(["/legacy"]));
            Ok(((), true))
        },
    )
    .unwrap();
    let (reopened, _) =
        project_state_store::read_or_import(&state, || panic!("Legacy log must not replay"))
            .unwrap();
    assert_eq!(reopened[PROJECT_ORDER_KEY], json!(["/legacy"]));
    assert_eq!(
        fs::read_to_string(&legacy).unwrap(),
        legacy_json.to_string()
    );
    assert_eq!(fs::read_to_string(&oplog).unwrap(), operation_bytes);
}

#[test]
fn preserves_corrupt_state_and_does_not_publish_a_failed_import() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("legacy.json");
    let oplog = directory.path().join("legacy.jsonl");
    let state = directory.path().join("project-state.json");
    fs::write(&legacy, "{invalid legacy}").unwrap();
    let import = || project_state_store::import_legacy(&legacy, &oplog);
    assert!(project_state_store::read_or_import(&state, import).is_err());
    assert!(!state.exists());
    assert_eq!(fs::read_to_string(&legacy).unwrap(), "{invalid legacy}");

    fs::write(&state, "{invalid canonical}").unwrap();
    assert!(project_state_store::update_at(
        &state,
        None,
        || panic!("Corrupt state must not fall back"),
        |_| Ok(((), true))
    )
    .is_err());
    assert_eq!(fs::read_to_string(&state).unwrap(), "{invalid canonical}");
}

#[test]
fn sidebar_writer_contention_releases_and_revalidates_task_binding() {
    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join("project-state.json");
    fs::write(&state, "{}").unwrap();
    let expected = project_state_store::version(&state).unwrap();
    let attempts = std::cell::Cell::new(0);
    let result = project_state_store::update_guarded(
        &state,
        &expected,
        |payload| {
            payload.insert(PROJECT_ORDER_KEY.into(), json!(["/project"]));
            Ok(())
        },
        || {
            // The competing writer can finish only once the binding lease drops.
            attempts.set(attempts.get() + 1);
            if attempts.get() > 1 {
                return None;
            }
            let writer = fs::File::create(directory.path().join("project-state.lock")).unwrap();
            fs2::FileExt::try_lock_exclusive(&writer).unwrap();
            Some(writer)
        },
    );
    assert!(result.is_err());
    assert_eq!(attempts.get(), 2);
    assert_eq!(fs::read_to_string(&state).unwrap(), "{}");
}

#[test]
fn sidebar_publish_rechecks_snapshot_after_waiting_for_task_binding() {
    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join("project-state.json");
    fs::write(&state, "{}").unwrap();
    let expected = project_state_store::version(&state).unwrap();
    let result = project_state_store::update_guarded(
        &state,
        &expected,
        |payload| {
            payload.insert(PROJECT_ORDER_KEY.into(), json!(["/stale"]));
            Ok(())
        },
        || {
            let writer = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(directory.path().join("project-state.lock"))
                .unwrap();
            fs2::FileExt::try_lock_exclusive(&writer).unwrap();
            fs::write(&state, r#"{"other":true}"#).unwrap();
            Some(())
        },
    );
    assert!(result.is_err());
    assert_eq!(fs::read_to_string(&state).unwrap(), r#"{"other":true}"#);
}

#[test]
fn concurrent_updates_do_not_overwrite_other_projects() {
    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join("project-state.json");
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        for path in ["/first", "/second"] {
            let state = &state;
            let barrier = &barrier;
            scope.spawn(move || {
                barrier.wait();
                project_state_store::update_at(
                    state,
                    None,
                    || Ok(Map::new()),
                    |payload| {
                        upsert_codex_global_project_payload(payload, path, None);
                        Ok(((), true))
                    },
                )
                .unwrap();
            });
        }
    });
    let (payload, _) =
        project_state_store::read_or_import(&state, || panic!("No import after a write")).unwrap();
    let index = index_from_payload(&payload);
    assert!(index.project_for_path("/first").is_some());
    assert!(index.project_for_path("/second").is_some());
}

#[test]
fn legacy_duplicate_ids_keep_their_first_position_and_full_order_length() {
    let payload = json!({
        "pinned-thread-ids": ["task-a", "task-a", "", 42, "task-b"],
        "sidebar-project-thread-orders": {
            "project": {
                "sortKey": "manual",
                "threadIds": ["task-b", "task-b", "task-a"]
            }
        }
    });
    let index = index_from_payload(payload.as_object().unwrap());

    assert_eq!(index.pinned_thread_order("task-a"), Some(0));
    assert_eq!(index.pinned_thread_order("task-b"), Some(2));
    assert_eq!(index.pinned_thread_order("unknown"), None);
    assert!(index.is_thread_in_manual_order("project", "task-b"));
    assert_eq!(index.thread_sort_order("project", "task-b", 5), 0);
    assert_eq!(index.thread_sort_order("project", "task-a", 5), 2);
    assert_eq!(index.thread_sort_order("project", "unknown", 5), 8);
    assert_eq!(index.thread_sort_order("other-project", "unknown", 5), 5);
}

#[test]
fn root_index_matches_legacy_scope_specificity_and_sidebar_ties() {
    let payload = json!({
        "local-projects": {
            "first": {"name": " First "},
            "last": {"name": "Last"},
            "nested": {"name": "Nested"}
        },
        "project-writable-roots": {
            "first": [{"path": "/code/"}],
            "last": [{"path": "/code"}],
            "nested": [{"path": "/code/文档"}]
        },
        "remote-projects": [
            {"id": "mirror", "hostId": "remote", "remotePath": "/code/文档/child"},
            {"id": "remote-parent", "hostId": "remote", "remotePath": "/other"},
            {"id": "remote-child", "hostId": "remote", "remotePath": "/other/nested"}
        ],
        "project-order": ["first", "mirror", "nested", "last", "remote-parent", "remote-child"]
    });
    let index = index_from_payload(payload.as_object().unwrap());
    let first = index.project_for_key("first").unwrap();
    assert_eq!(first.name, "First");
    assert_eq!(first.roots, ["/code"]);
    for (path, project) in [
        ("/code", Some("last")),
        ("/code/./file", Some("last")),
        ("/code/文档/child/report", Some("nested")),
        ("/other/nested/child", Some("remote-child")),
        ("/code-sibling", None),
        ("/", None),
    ] {
        assert_eq!(
            index.project_for_path(path).map(|item| item.key.as_str()),
            project
        );
    }
}

#[test]
fn queued_cache_misses_share_one_snapshot_after_first_import() {
    let _guard = crate::test_env::lock();
    let directory = tempfile::tempdir().unwrap();
    let _home =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", directory.path().to_str().unwrap());
    let _legacy = crate::test_env::ScalarEnv::set("CODEX_HOME", directory.path().to_str().unwrap());
    let missing = codex_global_project_source_signature();
    assert!(missing.version.is_none());

    let first = refresh_codex_global_project_cache_with_signature(missing.clone());
    let queued = refresh_codex_global_project_cache_with_signature(missing);

    assert!(Arc::ptr_eq(&first, &queued));
    assert!(Arc::ptr_eq(&first, &CodexGlobalProjectIndex::load()));
}

#[test]
fn malformed_sidebar_containers_are_not_missing_entries() {
    for section in [SIDEBAR_PROJECT_THREAD_ORDERS_KEY, PROJECT_APPEARANCES_KEY] {
        let mut payload = Map::new();
        assert!(sidebar_entry(&payload, section, "p").unwrap().is_none());
        for invalid in [json!(false), json!({"p":null})] {
            payload.insert(section.to_owned(), invalid);
            assert!(sidebar_entry(&payload, section, "p").is_err());
        }
    }
}
