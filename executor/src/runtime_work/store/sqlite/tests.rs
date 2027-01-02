use super::*;

#[test]
fn guarded_upsert_writes_task_rows_without_replacing_collection_metadata() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("index.json");
    let path = directory.path().join("tasks.sqlite");
    let owner = RuntimeWorkStore::open_device(legacy.clone(), &path, true);
    let pending = |id: &str| RuntimeTaskLink::new_pending(id.into(), "/tmp".into(), id.into());
    owner.try_upsert_task(pending("source")).unwrap();
    owner.bind_issue_conversation("issue", "source").unwrap();

    let peer = RuntimeWorkStore::open_device(legacy, &path, false);
    let sql = Connection::open(&path).unwrap();
    sql.execute_batch(
        "CREATE TRIGGER forbid_collection_replacement BEFORE UPDATE OF collection_metadata
         ON runtime_work_import BEGIN SELECT RAISE(ABORT, 'expected only task rows'); END;",
    )
    .unwrap();

    let denied = owner
        .try_upsert_task_if_source_matches(pending("denied"), Some("other"), Some("issue"), |_| {
            panic!("the source must not be evaluated when the issue binding does not match");
        })
        .unwrap();
    assert!(denied.is_none());
    assert!(peer.get_task("denied").is_none());

    let created = owner
        .try_upsert_task_if_source_matches(
            pending("allowed"),
            Some("source"),
            Some("issue"),
            |source| source.is_some_and(|task| task.local_task_id == "source"),
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        peer.get_task("allowed").unwrap().snapshot_revision,
        created.snapshot_revision
    );
    assert_eq!(peer.issue_conversation("issue").as_deref(), Some("source"));

    let persisted = peer.get_task("allowed").unwrap();
    let mut same_revision = created;
    same_revision.updated_at = persisted.updated_at + 1;
    let unchanged = owner.try_upsert_task(same_revision).unwrap();
    assert_eq!(unchanged.snapshot_revision, persisted.snapshot_revision);
    assert_eq!(
        peer.get_task("allowed").unwrap().updated_at,
        persisted.updated_at
    );
}

#[test]
fn worktree_reclaim_uses_sqlite_link_and_unlink_state_after_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("index.json");
    let database = directory.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    let workspace = "/tmp/provider-worktree";
    store
        .try_upsert_task(RuntimeTaskLink::new_pending(
            "task".into(),
            workspace.into(),
            "Task".into(),
        ))
        .unwrap();
    assert!(store.task_index_is_readable());
    assert_eq!(
        store
            .with_reclaimable_worktree("task", workspace, false, Ok)
            .unwrap(),
        None
    );

    store.delete_task("task").unwrap();
    let reopened = RuntimeWorkStore::open_device(legacy, &database, false);
    let unlinked_at = reopened
        .with_reclaimable_worktree("task", workspace, false, Ok)
        .unwrap()
        .flatten()
        .expect("unlink timestamp survives reopening the database");
    assert!(unlinked_at > 0);
}

#[test]
fn secondary_worktree_unlinks_survive_task_update_and_deletion() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("index.json");
    let database = directory.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    let removed = "/tmp/removed-worktree";
    let retained = "/tmp/retained-worktree";
    let mut task =
        RuntimeTaskLink::new_pending("task".into(), "/tmp/primary-worktree".into(), "Task".into());
    task.managed_worktree_paths = vec![removed.into(), retained.into()];
    store.try_upsert_task(task).unwrap();
    store
        .try_update_task("task", |task| {
            task.managed_worktree_paths.retain(|path| path != removed);
        })
        .unwrap()
        .unwrap();

    let unlink = |store: &RuntimeWorkStore, workspace: &str| {
        store
            .with_reclaimable_worktree("worktree-owner", workspace, false, Ok)
            .unwrap()
    };
    let removed_at = unlink(&store, removed).flatten().unwrap();
    assert_eq!(unlink(&store, retained), None);

    store.delete_task("task").unwrap();
    let reopened = RuntimeWorkStore::open_device(legacy, &database, false);
    assert_eq!(unlink(&reopened, removed), Some(Some(removed_at)));
    assert!(unlink(&reopened, retained).flatten().is_some());
}

#[test]
fn runtime_event_ownership_reader_observes_staged_snapshot_replacement() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("index.json");
    let path = directory.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &path, true);
    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "restored-task".into(),
        "/tmp".into(),
        "Restored".into(),
        "codex",
    );
    task.thread_id = Some("restored-thread".into());
    store
        .commit_scoped_native_restore(
            task,
            None,
            &NativeRestoreBinding {
                task_id: "restored-task".into(),
                thread_id: "restored-thread".into(),
                account_scope: "a".repeat(64),
                transcript_id: "archive".into(),
                sequence: 1,
            },
        )
        .unwrap();
    assert!(!store.public_runtime_addresses(&[Some("restored-thread")]));
    assert!(!store.public_runtime_issue_status_address("restored-task"));
    assert!(store.public_runtime_addresses(&[Some("public"), None, None, None, None]));
    assert!(!store.public_runtime_addresses(&[None, None, None, None, Some("restored-task")]));
    assert!(!store.public_runtime_addresses(&[
        Some("public"),
        None,
        None,
        None,
        Some("restored-thread")
    ]));

    fs::write(&legacy, "{}").unwrap();
    TaskDatabase::open_migrated(&path)
        .unwrap()
        .unwrap()
        .replace_staged_snapshot(&legacy)
        .unwrap();
    assert!(store.public_runtime_addresses(&[Some("restored-thread")]));
    assert!(store.public_runtime_issue_status_address("restored-task"));
}

#[test]
fn invalid_handoff_metadata_isolated_on_open_preserves_transcripts_and_blocks_export() {
    let root = tempfile::tempdir().unwrap();
    let index = root.path().join("index.json");
    let path = root.path().join("tasks.sqlite");
    let open = || RuntimeWorkStore::open_device(index.clone(), &path, true);
    let store = open();
    for id in ["broken", "healthy"] {
        let mut task =
            RuntimeTaskLink::new_pending_with_runtime(id.into(), String::new(), id.into(), "acp");
        task.runtime_handle["messages"] = serde_json::json!([{"id":id,"content":id}]);
        task.runtime_handle["userMessagePresentations"] =
            serde_json::json!([{"clientUserMessageId":id,"content":id}]);
        store.try_upsert_task(task).unwrap();
    }
    drop(store);
    let db = TaskDatabase::open_migrated(&path).unwrap().unwrap();
    let original: Vec<u8> = db
        .connection
        .query_row(
            "SELECT metadata FROM runtime_work_tasks WHERE task_id='broken'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    db.connection
        .execute_batch(
            "UPDATE runtime_work_tasks SET metadata =
            CAST(json_set(CAST(metadata AS TEXT), '$.handoff_count', -1) AS BLOB)
            WHERE task_id='broken';",
        )
        .unwrap();
    let reopened = open();
    assert!(reopened.task_index_is_readable());
    assert!(reopened.get_task("broken").is_none());
    let replacement = RuntimeTaskLink::new_pending("broken".into(), String::new(), "New".into());
    assert_eq!(
        reopened.try_upsert_task(replacement).unwrap_err().kind(),
        io::ErrorKind::AlreadyExists
    );
    let healthy = reopened.get_task("healthy").unwrap();
    assert_eq!(healthy.runtime_handle["messages"][0]["content"], "healthy");
    reopened
        .try_update_task("healthy", |task| task.title = "Saved".into())
        .unwrap()
        .unwrap();
    let export = root.path().join("export.json");
    assert!(db.export_legacy(&export).is_err());
    assert!(!export.exists());
    assert_eq!(
        db.task("broken").err().unwrap().kind(),
        io::ErrorKind::InvalidData
    );
    drop(reopened);
    // Repair only the metadata and verify both sets of child rows survived.
    db.connection
        .execute(
            "UPDATE runtime_work_tasks SET metadata=?1 WHERE task_id='broken'",
            [original],
        )
        .unwrap();
    let repaired = open();
    assert_eq!(repaired.get_task("healthy").unwrap().title, "Saved");
    let broken = repaired.get_task("broken").unwrap();
    for key in ["messages", "userMessagePresentations"] {
        assert_eq!(broken.runtime_handle[key][0]["content"], "broken");
    }
    db.export_legacy(&export).unwrap();
}

#[test]
fn peers_apply_turn_rows_without_reading_retained_history() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("index.json");
    let path = home.path().join("tasks.sqlite");
    let owner = RuntimeWorkStore::open_device(legacy.clone(), &path, true);
    let mut task =
        RuntimeTaskLink::new_pending_with_runtime("task".into(), "".into(), "Task".into(), "acp");
    let old_message = serde_json::json!({"id":"old","content":"Retained turn"});
    let old_presentation =
        serde_json::json!({"clientUserMessageId":"old","content":"Retained overlay"});
    task.runtime_handle["delegatedCiWait"] =
        serde_json::json!({"scope":{"first":true,"second":true,"keep":true}});
    task.runtime_handle["connectionEventSubscriptions"] = serde_json::json!([
        {"subscription_key":"first","wait_for_event":true,"status":"armed"},
        {"subscription_key":"second","wait_for_event":true,"status":"armed"},
        {"subscription_key":"keep","wait_for_event":true,"status":"armed"}
    ]);
    task.runtime_handle["messages"] = serde_json::json!([old_message]);
    task.runtime_handle["userMessagePresentations"] = serde_json::json!([old_presentation, {"clientUserMessageId":"active","content":"Original"}]);
    owner.try_upsert_task(task).unwrap();
    let peer = RuntimeWorkStore::open_device(legacy.clone(), &path, false);
    let original_revision = peer.get_task("task").unwrap().snapshot_revision;
    let sql = Connection::open(&path).unwrap();
    // Both stores have loaded these rows. Any reload of either old payload now fails to decode.
    sql.execute_batch(
        "UPDATE runtime_work_messages SET payload = x'00' WHERE task_id = 'task' AND ordinal = 0;
         UPDATE runtime_work_presentations SET payload = x'00' WHERE task_id = 'task' AND ordinal = 0;",
    ).unwrap();
    // A wait-only change must leave the loaded transcript and its indexes intact.
    let remove = |key: &str| {
        assert!(owner
            .remove_ci_wait("task", "scope", key, key, "keep")
            .unwrap())
    };
    remove("first");
    let retained = peer.get_task("task").unwrap();
    let first_revision = retained.snapshot_revision;
    assert_ne!(first_revision, original_revision);
    assert!(retained.runtime_handle["delegatedCiWait"]["scope"]
        .get("first")
        .is_none());
    assert_eq!(retained.runtime_handle["messages"][0], old_message);
    assert_eq!(
        retained.runtime_handle["userMessagePresentations"][0],
        old_presentation
    );
    let append = |id: &str, content: &str| {
        owner.record_shell_message(
            "task",
            id,
            Some(serde_json::json!({"id":id,"turnId":id,"content":content})),
            Some(serde_json::json!({"clientUserMessageId":"active","content":content})),
            |task| task.title = content.to_owned(),
        )
    };
    append("next", "Second turn").unwrap();
    owner
        .try_update_task("task", |task| {
            task.runtime_handle["executorSession"] =
                serde_json::json!({"sessionId":"provider-session"});
        })
        .unwrap()
        .unwrap();
    append("latest", "Third turn").unwrap();
    // A mixed batch needs both the new rows and the final wait projection.
    remove("second");
    let synced = peer.get_task("task").unwrap();
    assert_eq!(
        synced.runtime_handle["delegatedCiWait"]["scope"],
        serde_json::json!({"keep":true})
    );
    assert_ne!(synced.snapshot_revision, first_revision);
    assert_eq!(
        synced.snapshot_revision,
        owner.get_task("task").unwrap().snapshot_revision
    );
    assert_eq!(synced.title, "Third turn");
    assert_eq!(
        synced.runtime_handle["executorSession"]["sessionId"],
        "provider-session"
    );
    assert_eq!(synced.runtime_handle["messages"][0], old_message);
    assert_eq!(synced.runtime_handle["messages"][1]["id"], "next");
    assert_eq!(synced.runtime_handle["messages"][2]["id"], "latest");
    assert_eq!(
        synced.runtime_handle["userMessagePresentations"][0],
        old_presentation
    );
    assert_eq!(
        synced.runtime_handle["userMessagePresentations"][1]["content"],
        "Third turn"
    );

    sql.execute_batch(
        "CREATE TRIGGER reject_delta BEFORE INSERT ON runtime_work_turn_changes
         BEGIN SELECT RAISE(ABORT, 'change record interrupted'); END;",
    )
    .unwrap();
    assert!(append("interrupted", "Uncommitted turn").is_none());
    assert_eq!(
        peer.get_task("task").unwrap().snapshot_revision,
        synced.snapshot_revision
    );
    assert_eq!(peer.get_task("task").unwrap().title, synced.title);
    sql.execute_batch("DROP TRIGGER reject_delta").unwrap();
    append("interrupted", "Committed turn").unwrap();
    owner.settle_task("task", |_| (true, None), || ()).unwrap();
    append("fresh", "After clear").unwrap();
    let cleared = peer.get_task("task").unwrap();
    assert_eq!(
        cleared.runtime_handle["messages"].as_array().unwrap().len(),
        1
    );
    assert_eq!(cleared.runtime_handle["messages"][0]["id"], "fresh");
    assert_eq!(
        cleared.runtime_handle["userMessagePresentations"][0],
        old_presentation
    );
    assert_eq!(
        cleared.runtime_handle["userMessagePresentations"][1]["content"],
        "After clear"
    );

    sql.execute(
        "UPDATE runtime_work_presentations SET payload = ?1 WHERE task_id = 'task' AND ordinal = 0",
        [serde_json::to_vec(&old_presentation).unwrap()],
    )
    .unwrap();
    append("later", "After another turn").unwrap();
    owner
        .try_update_task_with_transcript("task", |task| {
            let messages = task.runtime_handle["messages"].as_array_mut().unwrap();
            messages[0]["content"] = serde_json::json!("Revised turn");
            messages.truncate(1);
        })
        .unwrap()
        .unwrap();
    let revised = peer.get_task("task").unwrap();
    assert_eq!(
        revised.runtime_handle["messages"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        revised.runtime_handle["messages"][0]["content"],
        "Revised turn"
    );
    assert_eq!(
        revised.snapshot_revision,
        owner.get_task("task").unwrap().snapshot_revision
    );

    let restarted = RuntimeWorkStore::open_device(legacy, &path, false);
    assert_eq!(
        restarted.get_task("task").unwrap().runtime_handle,
        revised.runtime_handle
    );
}

#[test]
fn normalizes_existing_role_receipts_and_preserves_them_in_legacy_exports() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("index.json");
    let path = home.path().join("tasks.sqlite");
    let imported = serde_json::json!({"version":1,"tasks":{
        "role":{"local_task_id":"role","runtime":"acp","runtime_handle": {
            "standInRoleConsumedResults":["imported-command"]
        }}
    }});
    fs::write(&legacy, serde_json::to_vec(&imported).unwrap()).unwrap();
    let db = TaskDatabase::open(&path, &legacy).unwrap();
    assert!(db.has_role_receipt("role", "imported-command").unwrap());
    db.connection
        .execute_batch(
            "DROP TABLE runtime_work_role_receipts;
         DROP TABLE runtime_work_turn_changes;
         UPDATE runtime_work_tasks
         SET metadata = CAST(json_set(CAST(metadata AS TEXT),
             '$.runtime_handle.standInRoleConsumedResults',
             json('[\"previous-command\",\"previous-command\"]')) AS BLOB)
         WHERE task_id = 'role';",
        )
        .unwrap();
    drop(db);

    let db = TaskDatabase::open_migrated(&path).unwrap().unwrap();
    assert!(table_exists(&db.connection, TURN_CHANGES_TABLE).unwrap());
    assert!(db.has_role_receipt("role", "previous-command").unwrap());
    assert!(!db.has_role_receipt("role", "unknown-command").unwrap());
    assert!(db
        .task("role")
        .unwrap()
        .unwrap()
        .runtime_handle
        .get(ROLE_RECEIPTS_FIELD)
        .is_none());
    let export = home.path().join("export.json");
    db.export_legacy(&export).unwrap();
    let exported: Value = serde_json::from_slice(&fs::read(export).unwrap()).unwrap();
    assert_eq!(
        exported["tasks"]["role"]["runtime_handle"][ROLE_RECEIPTS_FIELD],
        serde_json::json!(["previous-command"])
    );
    let plan: String = db.connection.query_row(
        "EXPLAIN QUERY PLAN SELECT 1 FROM runtime_work_role_receipts WHERE task_id = ?1 AND command_id = ?2",
        params!["role", "previous-command"], |row| row.get(3),
    ).unwrap();
    assert!(
        plan.contains("USING PRIMARY KEY (task_id=? AND command_id=?)"),
        "{plan}"
    );
}

#[test]
fn imports_the_old_file_then_commits_task_and_turn_rows_atomically() {
    let root = tempfile::tempdir().unwrap();
    let legacy = root.path().join("index.json");
    let path = root.path().join("index.sqlite");
    let payload = serde_json::json!({"version":1,"tasks":{
        "task":{"local_task_id":"task","runtime":"acp","runtime_handle":{
            "providerInstanceId":"acp-provider","messages":[{"role":"user","turnId":"old"}]
        }},
        "other":{"local_task_id":"other","title":"Other"}
    }});
    let original = serde_json::to_vec(&payload).unwrap();
    fs::write(&legacy, &original).unwrap();
    let db = TaskDatabase::open(&path, &legacy).unwrap();
    db.connection
        .execute_batch("DROP TABLE runtime_work_portable_turns")
        .unwrap();
    drop(db);
    let mut db = TaskDatabase::open_migrated(&path).unwrap().unwrap();
    assert_eq!(
        db.portable_turn("task", "old").unwrap().unwrap()["status"],
        "not_committed"
    );
    assert!(db.portable_turn("absent", "old").unwrap().is_none());
    let mut updated = db.task("task").unwrap().unwrap();
    assert_eq!(updated.runtime_handle["messages"][0]["turnId"], "old");
    updated
        .runtime_handle
        .as_object_mut()
        .unwrap()
        .remove("messages");
    updated.title = "Updated".into();
    let added = serde_json::json!({
        "role":"assistant","turnId":"new","content":"",
        "blocks":[{"rawInput":{"path":"must not be exported"}}]
    });
    let write = |operation, turn, terminal_status| IncrementalWrite {
        handoff: None,
        turn: Some((operation, turn, &added)),
        revision: None,
        presentation: None,
        clear_messages: false,
        allow_duplicate_message: false,
        fallback_local_execution: None,
        role_receipt: None,
        removed_workspaces: &[],
        terminal_status,
        changed: true,
    };
    let mut generation = db.generation().unwrap();
    assert!(db
        .record_turn(
            &mut generation,
            &updated,
            write("turn:new", "new", Some(PortableTurnStatus::Completed))
        )
        .unwrap()
        .is_some());
    assert!(db
        .record_turn(
            &mut generation,
            &updated,
            write("turn:new", "new", Some(PortableTurnStatus::Completed))
        )
        .unwrap()
        .is_none());
    let mut other = db.task("other").unwrap().unwrap();
    other.runtime = "claude_code".into();
    db.record_turn(
        &mut generation,
        &other,
        write("other:new", "new", Some(PortableTurnStatus::Cancelled)),
    )
    .unwrap()
    .unwrap();
    db.record_turn(
        &mut generation,
        &other,
        write("other:waiting", "waiting", None),
    )
    .unwrap()
    .unwrap();
    db.connection
        .execute_batch(
            "CREATE TRIGGER reject_turn BEFORE INSERT ON runtime_work_portable_turns
             BEGIN SELECT RAISE(ABORT, 'test failed turn'); END;",
        )
        .unwrap();
    updated.title = "Interrupted".into();
    assert!(db
        .record_turn(
            &mut generation,
            &updated,
            write(
                "turn:interrupted",
                "interrupted",
                Some(PortableTurnStatus::Failed)
            ),
        )
        .is_err());
    drop(db);

    let restored = TaskDatabase::open(&path, &legacy).unwrap();
    assert_eq!(
        restored.portable_turn("task", "new").unwrap().unwrap(),
        serde_json::json!({"turnId":"new","status":"completed","text":""})
    );
    assert_eq!(
        restored.portable_turn("other", "new").unwrap().unwrap()["status"],
        "cancelled"
    );
    for (task, turn) in [("task", "interrupted"), ("other", "waiting")] {
        assert_eq!(
            restored.portable_turn(task, turn).unwrap().unwrap()["status"],
            "not_committed"
        );
    }
    let plan: Vec<String> = restored
        .connection
        .prepare(&format!("EXPLAIN QUERY PLAN {PORTABLE_TURN_QUERY}"))
        .unwrap()
        .query_map(["task", "new"], |row| row.get(3))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(
        plan.iter()
            .any(|row| row.contains("USING PRIMARY KEY (task_id=? AND turn_id=?)")),
        "{plan:?}"
    );
    assert!(!plan.iter().any(|row| row.contains("messages")), "{plan:?}");
    let restored_task = restored.task("task").unwrap().unwrap();
    assert_eq!(restored_task.title, "Updated");
    assert_eq!(restored_task.runtime_handle["messages"][1]["turnId"], "new");
    assert_eq!(
        restored_task.runtime_handle["messages"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let backup = root.path().join("rollback.json");
    restored.export_legacy(&backup).unwrap();
    let rollback = RuntimeWorkStore::new(backup);
    let task = rollback.get_task("task").unwrap();
    assert_eq!(task.title, "Updated");
    assert_eq!(task.runtime_handle["messages"][0]["turnId"], "old");
    assert_eq!(task.runtime_handle["messages"][1]["turnId"], "new");
    assert_eq!(restored.task("other").unwrap().unwrap().title, "Other");
    restored
        .connection
        .execute(
            "UPDATE runtime_work_messages SET payload = x'00' WHERE task_id = 'task' AND ordinal = 1",
            [],
        )
        .unwrap();
    assert_eq!(
        restored.portable_turn("task", "new").unwrap().unwrap(),
        serde_json::json!({"turnId":"new","status":"completed","text":""})
    );
    assert_eq!(fs::read(legacy).unwrap(), original);
}

#[test]
fn scoped_personal_admission_is_durable_and_never_relabels_existing_task() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("index.json");
    let path = home.path().join("tasks.sqlite");
    let task = |id: &str| {
        let mut task = RuntimeTaskLink::new_pending_with_runtime(
            id.into(),
            "/tmp".into(),
            "Task".into(),
            "acp",
        );
        task.runtime_handle["executorSession"] =
            serde_json::json!({"sessionId":format!("native-{id}")});
        task
    };
    let account_a = "a".repeat(64);
    let account_b = "b".repeat(64);
    {
        let store = RuntimeWorkStore::open_device(legacy.clone(), &path, true);
        store
            .try_create_scoped_task(task("enrolled"), &account_a, "first-turn")
            .unwrap();
        store.try_upsert_task(task("unbound")).unwrap();
    }
    let reopened = RuntimeWorkStore::open_device(legacy.clone(), &path, false);
    assert_eq!(
        reopened.sync_enrollment("enrolled").unwrap().as_deref(),
        Some(account_a.as_str())
    );
    for id in ["enrolled", "unbound"] {
        let error = reopened
            .try_create_scoped_task(task(id), &account_b, "later-turn")
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
    }
    assert_eq!(
        reopened.sync_enrollment("enrolled").unwrap(),
        Some(account_a.clone())
    );
    assert_eq!(reopened.sync_enrollment("unbound").unwrap(), None);
    let ids = ["native-enrolled", "native-unbound", "unknown"];
    let owners = |account| {
        reopened
            .native_catalog_owners(&ids, account, |_, _, _| true)
            .unwrap()
    };
    assert_eq!(owners(Some(&account_a)).len(), 2);
    for scope in [None, Some(account_b.as_str())] {
        assert_eq!(
            owners(scope),
            BTreeMap::from([("native-unbound".into(), "unbound".into())])
        );
    }
    assert_eq!(
        reopened
            .sync_initial_turn_scope("enrolled", "first-turn", true)
            .unwrap(),
        Some(account_a)
    );
    assert_eq!(
        reopened
            .sync_initial_turn_scope("enrolled", "later-turn", true)
            .unwrap(),
        None
    );
    assert_eq!(
        reopened
            .sync_initial_turn_scope("unbound", "first-turn", true)
            .unwrap(),
        None
    );
    drop(reopened);
    let pre_provenance = Connection::open(&path).unwrap();
    pre_provenance
        .execute_batch("DROP TABLE runtime_work_sync_turn_provenance")
        .unwrap();
    drop(pre_provenance);
    let upgraded = RuntimeWorkStore::open_device(legacy, &path, false);
    assert_eq!(
        upgraded
            .sync_initial_turn_scope("enrolled", "first-turn", true)
            .unwrap(),
        None
    );
    assert!(upgraded
        .sync_initial_turn_scope("enrolled", "first-turn", false)
        .unwrap()
        .is_some());
}

#[test]
fn restored_native_account_binding_is_atomic_and_survives_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("index.json");
    let path = directory.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &path, true);
    let task = |id: &str, thread: &str| {
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            id.into(),
            "/tmp".into(),
            "Restored".into(),
            "codex",
        );
        link.thread_id = Some(thread.into());
        link
    };
    let mut binding = NativeRestoreBinding {
        task_id: "task".into(),
        thread_id: "thread".into(),
        account_scope: "a".repeat(64),
        transcript_id: "remote".into(),
        sequence: 5,
    };
    let link = store
        .commit_scoped_native_restore(task("task", "thread"), None, &binding)
        .unwrap();
    assert!(store
        .commit_native_restore(task("other", "thread"), None)
        .is_err());
    assert!(store
        .commit_native_restore(task("thread", "other-thread"), None)
        .is_err());
    assert_eq!(
        store.native_restore_by_thread("thread").unwrap(),
        Some(binding.clone())
    );

    let other = NativeRestoreBinding {
        task_id: "other".into(),
        thread_id: "other-thread".into(),
        ..binding.clone()
    };
    assert!(store
        .commit_scoped_native_restore(task("other", "other-thread"), None, &other)
        .is_err());
    assert!(store
        .list_task_summaries(true)
        .iter()
        .all(|task| task.local_task_id != "other"));
    assert_eq!(
        store.native_restore_by_thread("other-thread").unwrap(),
        None
    );
    let duplicate_thread = NativeRestoreBinding {
        thread_id: binding.thread_id.clone(),
        account_scope: "b".repeat(64),
        ..other.clone()
    };
    assert!(store
        .commit_scoped_native_restore(task("other", "thread"), None, &duplicate_thread)
        .is_err());
    store
        .mark_deleted_archived_link(&task("deleted", "other-thread"))
        .unwrap();
    let deleted_thread = NativeRestoreBinding {
        transcript_id: "remote-other".into(),
        ..other
    };
    assert!(store
        .commit_scoped_native_restore(task("other", "other-thread"), None, &deleted_thread)
        .is_err());
    let wrong_account = NativeRestoreBinding {
        account_scope: "b".repeat(64),
        sequence: 6,
        ..binding.clone()
    };
    assert!(store
        .commit_scoped_native_restore(link.clone(), Some(&link), &wrong_account)
        .is_err());
    assert!(store
        .commit_scoped_native_restore(link.clone(), Some(&link), &binding)
        .is_err());
    assert!(store
        .commit_native_restore(link.clone(), Some(&link))
        .is_err());
    assert!(store
        .rekey_task_when("task", "unbound-copy", |_| true, |_| {})
        .is_none());
    assert_eq!(
        store.native_restore_by_task("task").unwrap(),
        Some(binding.clone())
    );
    assert!(store.get_task("unbound-copy").is_none());
    binding.sequence = 6;
    let updated = store
        .commit_scoped_native_restore(link.clone(), Some(&link), &binding)
        .unwrap();
    assert!(store
        .commit_scoped_native_restore(link.clone(), Some(&link), &binding)
        .is_err());

    drop(store);
    let reopened = RuntimeWorkStore::open_device(legacy, &path, false);
    assert_eq!(
        reopened.native_restore_by_task("task").unwrap(),
        Some(binding.clone())
    );
    assert_eq!(
        reopened.native_restore_by_thread("thread").unwrap(),
        Some(binding)
    );
    assert_eq!(
        reopened.list_task_summaries(true)[0].snapshot_revision,
        updated.snapshot_revision
    );
}

#[test]
fn account_native_restore_commit_rejects_stale_index_without_refreshing() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("index.json");
    let path = directory.path().join("tasks.sqlite");
    let writer = RuntimeWorkStore::open_device(legacy.clone(), &path, true);
    let restorer = RuntimeWorkStore::open_device(legacy, &path, false);
    let task = |id: &str| {
        RuntimeTaskLink::new_pending_with_runtime(id.into(), "/tmp".into(), "Task".into(), "codex")
    };
    let mut restored = task("private");
    restored.thread_id = Some("private-thread".into());
    let binding = NativeRestoreBinding {
        task_id: "private".into(),
        thread_id: "private-thread".into(),
        account_scope: "a".repeat(64),
        transcript_id: "remote".into(),
        sequence: 1,
    };

    writer.try_upsert_task(task("unrelated")).unwrap();
    let stale = restorer
        .commit_scoped_native_restore(restored.clone(), None, &binding)
        .unwrap_err();
    assert_eq!(stale.kind(), io::ErrorKind::WouldBlock);
    assert_eq!(writer.native_restore_by_task("private").unwrap(), None);

    restorer.refresh_index_from_disk_if_changed();
    restorer
        .commit_scoped_native_restore(restored, None, &binding)
        .unwrap();
    assert_eq!(
        restorer.native_restore_by_task("private").unwrap(),
        Some(binding)
    );
}

#[test]
fn public_catalog_hides_native_restore_through_reopen_and_other_writer() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("index.json");
    let path = directory.path().join("tasks.sqlite");
    let writer = RuntimeWorkStore::open_device(legacy.clone(), &path, true);
    let task = |id: &str| {
        RuntimeTaskLink::new_pending_with_runtime(id.into(), "/tmp".into(), "Task".into(), "codex")
    };
    writer.try_upsert_task(task("ordinary")).unwrap();
    let reader = RuntimeWorkStore::open_device(legacy.clone(), &path, false);
    let mut restored = task("private");
    restored.thread_id = Some("private-thread".into());
    writer
        .commit_scoped_native_restore(
            restored,
            None,
            &NativeRestoreBinding {
                task_id: "private".into(),
                thread_id: "private-thread".into(),
                account_scope: "a".repeat(64),
                transcript_id: "cloud-chat".into(),
                sequence: 1,
            },
        )
        .unwrap();

    let reopened = RuntimeWorkStore::open_device(legacy, &path, false);
    for store in [&writer, &reader, &reopened] {
        let tasks = store.list_public_catalog_task_summaries(|_| true).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].local_task_id, "ordinary");
        assert!(!store.public_catalog_identity("private"));
        assert!(!store.public_catalog_identity("private-thread"));
        assert!(store.public_catalog_identity("ordinary"));
        assert!(!store
            .device_catalog_address_is_public("ordinary", Some("private-thread"))
            .unwrap());
        assert_eq!(store.list_task_summaries(true).len(), 2);
    }

    Connection::open(path)
        .unwrap()
        .execute("UPDATE runtime_work_import SET generation = 0", [])
        .unwrap();
    assert!(reader.refresh_catalog_visibility().is_err());
    assert!(reader
        .device_catalog_address_is_public("ordinary", None)
        .is_err());
    assert!(reader.list_public_catalog_task_summaries(|_| true).is_err());
}

#[test]
fn visible_transcript_positions_survive_revision_rollback_and_backfill() {
    let root = tempfile::tempdir().unwrap();
    let legacy = root.path().join("index.json");
    let path = root.path().join("index.sqlite");
    let payload = serde_json::json!({"version":1,"tasks":{
        "task":{"local_task_id":"task","runtime":"claude_code","runtime_handle":{"messages":[
            {"id":"prefix","role":"assistant"},
            {"id":"original","role":"user","turnId":"source"},
            {"id":"intervening","role":"assistant"}
        ]}}
    }});
    fs::write(&legacy, serde_json::to_vec(&payload).unwrap()).unwrap();
    let mut db = TaskDatabase::open(&path, &legacy).unwrap();
    let mut metadata = db.task("task").unwrap().unwrap();
    metadata
        .runtime_handle
        .as_object_mut()
        .unwrap()
        .remove("messages");
    let source = serde_json::json!({"id":"source-reply","role":"assistant","turnId":"source","content":"original"});
    let replacement = serde_json::json!({"id":"replacement-reply","role":"assistant","turnId":"replacement","content":"edited"});
    let user = serde_json::json!({"id":"replacement-user","role":"user","turnId":"replacement"});
    let write = |operation, turn, message, revision| IncrementalWrite {
        handoff: None,
        turn: Some((operation, turn, message)),
        revision,
        presentation: None,
        clear_messages: false,
        allow_duplicate_message: false,
        fallback_local_execution: None,
        role_receipt: None,
        removed_workspaces: &[],
        terminal_status: Some(PortableTurnStatus::Completed),
        changed: true,
    };
    let mut generation = db.generation().unwrap();
    db.record_turn(
        &mut generation,
        &metadata,
        write("source-reply", "source", &source, None),
    )
    .unwrap()
    .unwrap();
    let visible_ids = |db: &TaskDatabase| {
        let page = db
            .visible_transcript_page("task", None, |total| 1..total)
            .unwrap()
            .unwrap();
        assert_eq!(page.task.local_task_id, "task");
        assert_eq!(page.total, 4);
        assert_eq!(page.range, 1..4);
        page.messages
            .into_iter()
            .map(|message| message["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let revise = |db: &mut TaskDatabase, generation: &mut u64| {
        db.record_turn(
            generation,
            &metadata,
            write(
                "replacement-reply",
                "replacement",
                &replacement,
                Some(TurnRevision {
                    retired: None,
                    source_turn_id: "source",
                    source_session_id: "original",
                    user: &user,
                }),
            ),
        )
    };
    db.connection
        .execute_batch(
            "CREATE TRIGGER reject_visible_revision BEFORE INSERT ON runtime_work_turn_changes
         BEGIN SELECT RAISE(ABORT, 'commit failure'); END;",
        )
        .unwrap();
    assert!(revise(&mut db, &mut generation).is_err());
    assert_eq!(
        visible_ids(&db),
        ["original", "intervening", "source-reply"]
    );
    db.connection
        .execute_batch("DROP TRIGGER reject_visible_revision")
        .unwrap();
    revise(&mut db, &mut generation).unwrap().unwrap();
    assert_eq!(
        visible_ids(&db),
        ["intervening", "replacement-user", "replacement-reply"]
    );
    assert_eq!(
        db.portable_turn("task", "source").unwrap().unwrap()["text"],
        "original"
    );
    assert_eq!(
        db.task("task").unwrap().unwrap().runtime_handle["messages"]
            .as_array()
            .unwrap()
            .len(),
        6
    );

    db.connection
        .execute_batch(
            "DROP TRIGGER runtime_work_visible_messages_append;
         DROP TABLE runtime_work_visible_messages;",
        )
        .unwrap();
    drop(db);
    let migrated = TaskDatabase::open_migrated(&path).unwrap().unwrap();
    assert_eq!(
        visible_ids(&migrated),
        ["intervening", "replacement-user", "replacement-reply"]
    );
}

#[test]
fn presentation_exceptions_backfill_and_follow_message_writes() {
    let root = tempfile::tempdir().unwrap();
    let legacy = root.path().join("index.json");
    let path = root.path().join("index.sqlite");
    let presentation = serde_json::json!({
        "clientUserMessageId": "prompt", "ensureVisible": "\tYES\u{a0}", "content": "Prompt"
    });
    let payload = serde_json::json!({"version":1,"tasks":{
        "task":{"local_task_id":"task","runtime":"claude_code","runtime_handle":{
            "messages":[{"role":"assistant"}],"userMessagePresentations":[presentation]
        }}
    }});
    fs::write(&legacy, serde_json::to_vec(&payload).unwrap()).unwrap();
    let db = TaskDatabase::open(&path, &legacy).unwrap();
    let projections = |db: &TaskDatabase| {
        db.visible_transcript_page("task", None, |total| 0..total)
            .unwrap()
            .unwrap()
            .projections
    };
    assert_eq!(projections(&db), None);
    // Recreate the schema from before exception indexing without discarding the
    // stored messages, presentations, or visible positions.
    db.connection
        .execute_batch(
            "DROP TRIGGER runtime_work_presentation_exceptions_message_INSERT;
             DROP TRIGGER runtime_work_presentation_exceptions_message_DELETE;
             DROP TRIGGER runtime_work_presentation_exceptions_message_UPDATE;
             DROP TRIGGER runtime_work_presentation_exceptions_presentation_INSERT;
             DROP TRIGGER runtime_work_presentation_exceptions_presentation_DELETE;
             DROP TRIGGER runtime_work_presentation_exceptions_presentation_UPDATE;
             DROP INDEX runtime_work_presentations_unindexed_ids;
             DROP INDEX runtime_work_presentations_requiring_message;
             DROP TABLE runtime_work_presentation_exceptions;",
        )
        .unwrap();
    drop(db);
    let mut db = TaskDatabase::open_migrated(&path).unwrap().unwrap();
    assert_eq!(projections(&db), None);
    assert!(db.has_user_message_presentation("task", "prompt").unwrap());

    let legacy_message = serde_json::json!({
        "role": "user", "clientUserMessageId": 0, "client_user_message_id": "\tprompt\u{a0}"
    });
    let duplicate = serde_json::json!({"role":"user","clientUserMessageId":"prompt"});
    insert_message(&db.connection, "task", 1, None, &legacy_message).unwrap();
    assert_eq!(projections(&db), Some(vec![presentation]));
    let tx = db.connection.transaction().unwrap();
    insert_message(&tx, "task", 2, None, &duplicate).unwrap();
    assert!(presentation_eligibility::has_exceptions(&tx, "task").unwrap());
    tx.rollback().unwrap();
    assert!(projections(&db).is_some());

    insert_message(&db.connection, "task", 2, None, &duplicate).unwrap();
    assert_eq!(projections(&db), None);
    db.connection
        .execute("DELETE FROM runtime_work_messages WHERE ordinal = 2", [])
        .unwrap();
    assert!(projections(&db).is_some());
    db.connection
        .execute("DELETE FROM runtime_work_messages WHERE ordinal = 1", [])
        .unwrap();
    assert_eq!(projections(&db), None);
    assert!(db.has_user_message_presentation("task", "prompt").unwrap());

    upsert_presentation(
        &db.connection,
        "task",
        &serde_json::json!({"clientUserMessageId":"prompt","ensureVisible":false}),
    )
    .unwrap();
    assert_eq!(projections(&db), Some(vec![]));

    let other = serde_json::json!({"clientUserMessageId":"other"});
    let updated = serde_json::json!({"clientUserMessageId":"prompt","content":"Updated"});
    write_presentations(&db.connection, "task", 1, &[other.clone(), updated.clone()]).unwrap();
    insert_message(&db.connection, "task", 1, None, &legacy_message).unwrap();
    insert_message(&db.connection, "task", 2, None, &other).unwrap();
    assert_eq!(
        projections(&db),
        Some(vec![
            serde_json::json!({"clientUserMessageId":"prompt","ensureVisible":false}),
            updated,
            other,
        ])
    );
}

#[test]
fn upgrade_without_navigation_table_keeps_old_and_new_messages() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("tasks.sqlite");
    let open = |fresh| RuntimeWorkStore::open_device(home.path().join("index.json"), &path, fresh);
    let mut task =
        RuntimeTaskLink::new_pending_with_runtime("task".into(), "".into(), "Task".into(), "acp");
    let old = serde_json::json!({"id":"old","role":"assistant","content":"Earlier reply"});
    task.runtime_handle["messages"] = serde_json::json!([old]);
    open(true).try_upsert_task(task).unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE runtime_work_message_navigation")
        .unwrap();
    let user = serde_json::json!({"id":"new","role":"user","content":"Continue"});
    open(false)
        .record_shell_message("task", "turn", Some(user.clone()), None, |_| {})
        .unwrap();
    let history = open(false).read_visible_messages_tail("task", 3).unwrap();
    assert_eq!(history, [old, user]);
}
