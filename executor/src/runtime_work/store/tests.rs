use super::*;

#[test]
fn history_owner_batches_follow_id_and_recency_cursors_across_updates_and_reload() {
    let directory = tempfile::tempdir().unwrap();
    let legacy = directory.path().join("index.json");
    let sqlite = directory.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &sqlite, true);
    for (id, user, updated_at) in [("d", 7, 2), ("c", 8, 3), ("b", 7, 2), ("a", 7, 1)] {
        let mut task = RuntimeTaskLink::new_pending(id.into(), "/tmp".into(), id.into());
        task.runtime_handle["executionRequest"] = serde_json::json!({"user_id": user});
        task.updated_at = updated_at;
        store.try_upsert_task(task).unwrap();
    }
    let reader = RuntimeWorkStore::open_device(legacy.clone(), &sqlite, false);
    let ids = |store: &RuntimeWorkStore, cursor: &str, limit| {
        store
            .history_task_batch(7, cursor, limit)
            .into_iter()
            .map(|task| task.local_task_id)
            .collect::<Vec<_>>()
    };
    let recent_ids = |store: &RuntimeWorkStore, cursor: Option<(i64, &str)>, limit| {
        store
            .history_search_batch(7, cursor, limit)
            .into_iter()
            .map(|task| task.local_task_id)
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&store, "", 2), ["a", "b"]);
    assert_eq!(ids(&store, "b", 2), ["d"]);
    assert_eq!(recent_ids(&reader, None, 1), ["b"]);
    assert_eq!(recent_ids(&reader, Some((2, "b")), 2), ["d", "a"]);
    store
        .update_task("a", |task| {
            task.updated_at = 4;
            task.title = "Renamed".into();
        })
        .unwrap();
    assert_eq!(recent_ids(&store, None, 3), ["a", "b", "d"]);
    assert_eq!(recent_ids(&reader, None, 3), ["a", "b", "d"]);
    store
        .update_task("b", |task| {
            task.runtime_handle["executionRequest"]["user_id"] = serde_json::json!(8);
        })
        .unwrap();
    assert_eq!(ids(&reader, "", 2), ["a", "d"]);
    assert_eq!(recent_ids(&reader, None, 3), ["a", "d"]);
    store.delete_task("d").unwrap();
    assert!(recent_ids(&reader, Some((4, "a")), 2).is_empty());
    drop(store);
    let reopened = RuntimeWorkStore::open_device(legacy, &sqlite, false);
    assert_eq!(recent_ids(&reopened, None, 3), ["a"]);
}

#[test]
fn pending_archive_deletions_survive_alias_eviction_restart_and_restore_races() {
    for sqlite in [false, true] {
        let directory = tempfile::tempdir().unwrap();
        let open = || {
            let index = directory.path().join("index.json");
            if sqlite {
                RuntimeWorkStore::open_device(index, &directory.path().join("tasks.sqlite"), true)
            } else {
                RuntimeWorkStore::new(index)
            }
        };
        let owner = open();
        let task = owner
            .try_upsert_task(RuntimeTaskLink {
                local_task_id: "pending".into(),
                thread_id: Some("active-thread".into()),
                status: "archived".into(),
                runtime: "codex".into(),
                ..Default::default()
            })
            .unwrap();
        let peer = open();
        let mut restore = peer.unarchive_source(&task).unwrap().unwrap();
        restore.status = "active".into();
        for round in 0..2 {
            owner.mark_deleted_archived_link(&task).unwrap();
            owner
                .mark_deleted_archived_task_ids(
                    (0..=DELETED_ARCHIVED_TASK_ID_MAX_COUNT)
                        .map(|id| format!("historical-{round}-{id}")),
                )
                .unwrap();
            let reopened = open();
            for store in [&peer, &reopened] {
                assert!(store.is_deleted_archived_task_id("pending"));
                assert!(store.is_deleted_archived_task_id("active-thread"));
                assert!(store.unarchive_source(&task).is_err());
                assert!(store.commit_unarchive(restore.clone()).is_err());
                let index = store.index.lock().unwrap();
                assert_eq!(
                    index.deleted_archived_task_ids.len(),
                    DELETED_ARCHIVED_TASK_ID_MAX_COUNT
                );
                let marked_at = index.tasks["pending"].pending_archive_deletion_at.unwrap();
                let after_expiry = marked_at + DELETED_ARCHIVED_TASK_ID_TTL_MS + 1;
                for id in ["pending", "active-thread"] {
                    assert!(index.has_current_tombstone(id, after_expiry), "{id}");
                }
                assert!(!index.deleted_archived_task_ids.contains_key("pending"));
            }
            if round == 0 {
                reopened.unmark_deleted_archived_link(&task).unwrap();
                assert!(peer.unarchive_source(&task).unwrap().is_some());
                assert!(!open().is_deleted_archived_task_id("pending"));
            } else {
                assert!(!reopened.finish_archived_task_deletion(&task, &[]).unwrap());
                let marked = reopened.get_task_summary("pending").unwrap();
                assert!(reopened
                    .finish_archived_task_deletion(&marked, &[])
                    .unwrap());
                assert!(peer.unmark_deleted_archived_link(&marked).is_err());
                assert!(peer.get_task("pending").is_none());
                assert!(peer.is_deleted_archived_task_id("pending"));
                assert!(peer.is_deleted_archived_task_id("active-thread"));
                assert!(peer.commit_unarchive(restore.clone()).is_err());
                let after_expiry = current_time_ms() + DELETED_ARCHIVED_TASK_ID_TTL_MS + 1;
                let index = peer.index.lock().unwrap();
                for id in ["pending", "active-thread"] {
                    assert!(!index.has_current_tombstone(id, after_expiry), "{id}");
                }
            }
        }
        // The completed deletion must return to the normal history budget.
        // These IDs also sort first if the clock returned matching timestamps.
        owner
            .mark_deleted_archived_task_ids(
                (0..DELETED_ARCHIVED_TASK_ID_MAX_COUNT).map(|id| format!("a-{id}")),
            )
            .unwrap();
        let compacted = open();
        assert!(!compacted.is_deleted_archived_task_id("pending"));
        assert!(!compacted.is_deleted_archived_task_id("active-thread"));
        assert_eq!(
            compacted
                .index
                .lock()
                .unwrap()
                .deleted_archived_task_ids
                .len(),
            DELETED_ARCHIVED_TASK_ID_MAX_COUNT
        );
    }
}

#[test]
fn archived_cleanup_counts_blockers_across_task_updates_and_reload() {
    let directory = tempfile::tempdir().unwrap();
    let index_path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(index_path.clone());
    let workspace = "/workspace/shared";
    for id in ["one", "two"] {
        store.upsert_task(RuntimeTaskLink::new_pending(
            id.into(),
            workspace.into(),
            id.into(),
        ));
    }
    let can_reclaim = |store: &RuntimeWorkStore| {
        store
            .with_reclaimable_worktree("worktree-owner", workspace, true, |_| Ok(()))
            .unwrap()
            .is_some()
    };
    store.update_task("one", |task| task.status = "archived".into());
    assert!(!can_reclaim(&store));
    store
        .try_update_task("two", |task| {
            task.status = "archived".into();
            task.running = true;
        })
        .unwrap();
    assert!(!can_reclaim(&store));
    store.update_task("two", |task| task.running = false);
    assert!(can_reclaim(&store));
    let reopened = RuntimeWorkStore::new(index_path);
    assert!(can_reclaim(&reopened));
    reopened.update_task("one", |task| task.status = "active".into());
    assert!(!can_reclaim(&reopened));
    reopened.delete_task("one");
    assert!(can_reclaim(&reopened));
}

#[test]
fn workspace_task_lookup_tracks_moves_rekeys_and_persisted_changes() {
    let root = tempfile::tempdir().unwrap();
    let index = root.path().join("index.json");
    let store = RuntimeWorkStore::new(index.clone());
    let old = root.path().join("old").display().to_string();
    let new = root.path().join("new").display().to_string();
    let task_ids = |store: &RuntimeWorkStore, path: &str| {
        store
            .workspace_task_summaries(path, |_| true)
            .into_iter()
            .map(|task| task.local_task_id)
            .collect::<Vec<_>>()
    };
    store.upsert_task(RuntimeTaskLink::new_pending(
        "task".to_owned(),
        old.clone(),
        "Task".to_owned(),
    ));
    assert_eq!(task_ids(&store, &old), ["task"]);

    store.update_task("task", |task| task.workspace_path = new.clone());
    assert!(task_ids(&store, &old).is_empty());
    assert_eq!(task_ids(&store, &new), ["task"]);

    let reopened = RuntimeWorkStore::new(index);
    assert_eq!(task_ids(&reopened, &new), ["task"]);
    let renamed = "renamed-\"task";
    assert!(reopened
        .rekey_task_when("task", renamed, |_| false, |_| panic!("stale generation"))
        .is_none());
    assert_eq!(task_ids(&reopened, &new), ["task"]);
    reopened
        .rekey_task_when("task", renamed, |_| true, |_| {})
        .unwrap();
    assert_eq!(task_ids(&store, &new), [renamed]);
    reopened.delete_task(renamed).unwrap();
    assert!(task_ids(&store, &new).is_empty());
}

#[test]
fn atomic_write_replaces_existing_index() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    fs::write(&index_path, b"old index").expect("old index should be written");

    atomic_write_file(&index_path, b"new index").expect("index replacement should succeed");

    assert_eq!(
        fs::read(&index_path).expect("replaced index should be readable"),
        b"new index"
    );
    assert!(temporary_files(directory.path()).is_empty());
}

#[test]
fn atomic_write_preserves_open_readers_and_publishes_each_index() {
    use std::io::Read;

    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    let mut previous_payload = b"index 0".to_vec();
    atomic_write_file(&index_path, &previous_payload).expect("initial index should be written");

    for sequence in 1..=64 {
        let mut reader = fs::File::open(&index_path).expect("existing index should be opened");
        let payload = format!("index {sequence}").into_bytes();

        atomic_write_file(&index_path, &payload)
            .expect("index replacement must succeed while the old index is being read");

        let mut old_payload = Vec::new();
        reader
            .read_to_end(&mut old_payload)
            .expect("open readers must retain the complete old index");
        assert_eq!(old_payload, previous_payload);
        assert_eq!(
            fs::read(&index_path).expect("new index should be readable"),
            payload
        );
        previous_payload = payload;
    }
    assert!(temporary_files(directory.path()).is_empty());
}

#[test]
fn atomic_write_preserves_open_readers_beyond_windows_max_path() {
    use std::io::Read;

    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let mut parent = directory.path().to_path_buf();
    for _ in 0..5 {
        parent.push("long-index-directory-".repeat(3));
    }
    let index_path = parent.join("index.json");
    assert!(index_path.as_os_str().len() > 260);
    atomic_write_file(&index_path, b"old index").expect("long-path index should be created");
    let mut reader = fs::File::open(&index_path).expect("old index should be opened");

    atomic_write_file(&index_path, b"new index").expect("long-path index should be replaced");

    let mut old_payload = Vec::new();
    reader
        .read_to_end(&mut old_payload)
        .expect("old index should remain readable");
    assert_eq!(old_payload, b"old index");
    assert_eq!(
        fs::read(&index_path).expect("new index should be readable"),
        b"new index"
    );
    assert!(temporary_files(&parent).is_empty());
}

#[test]
fn atomic_write_cleans_up_temp_file_after_replace_failure() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    fs::create_dir(&index_path).expect("conflicting index directory should be created");
    let sentinel_path = index_path.join("sentinel");
    fs::write(&sentinel_path, b"existing index").expect("sentinel should be written");

    let error = atomic_write_file(&index_path, b"new index")
        .expect_err("replacing a non-empty directory should fail");

    assert!(
        error.to_string().contains("replace runtime work index"),
        "unexpected error: {error}"
    );
    assert_eq!(
        fs::read(&sentinel_path).expect("existing index should remain intact"),
        b"existing index"
    );
    assert!(temporary_files(directory.path()).is_empty());
}

#[test]
fn worktree_cleanup_retries_an_unreadable_index_with_the_same_signature() {
    let directory = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(directory.path().join("index.json"));
    store
        .try_upsert_task(RuntimeTaskLink::new_pending(
            "task".into(),
            directory.path().to_string_lossy().into_owned(),
            "Task".into(),
        ))
        .unwrap();
    store.index_file.lock().unwrap().readable = false;

    assert!(store.task_index_is_readable());
    assert!(store.get_task("task").is_some());
}

#[test]
fn task_writes_preserve_an_unreadable_or_unsupported_index() {
    for original in [b"not JSON".as_slice(), b"{\"version\":999}".as_slice()] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("index.json");
        fs::write(&path, original).unwrap();
        let store = RuntimeWorkStore::new(path.clone());
        let task =
            RuntimeTaskLink::new_pending("task".into(), "/tmp/worktree".into(), "Task".into());

        store.upsert_task(task.clone());
        assert!(store.try_upsert_task(task).is_err());
        assert!(store.try_update_task("task", |_| {}).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        assert!(!store.task_index_is_readable());
        assert!(store
            .with_reclaimable_worktree("unknown", "/tmp/worktree", false, |_| Ok(()))
            .is_err());

        fs::write(&path, b"{\"version\":1}").unwrap();
        let task =
            RuntimeTaskLink::new_pending("task".into(), "/tmp/worktree".into(), "Task".into());
        store.try_upsert_task(task).unwrap();
        assert!(store.task_index_is_readable());
    }
}

#[test]
fn failed_store_write_does_not_update_index_signature() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    fs::create_dir(&index_path).expect("conflicting index directory should be created");
    fs::write(index_path.join("sentinel"), b"existing index").expect("sentinel should be written");
    let store = RuntimeWorkStore::new(index_path);
    let signature_before = store
        .index_file
        .lock()
        .expect("index signature lock should be available")
        .signature;

    assert!(store
        .try_upsert_task(RuntimeTaskLink::new_pending(
            "unacknowledged-task".into(),
            directory.path().to_string_lossy().into_owned(),
            "Unacknowledged task".into(),
        ))
        .is_err());
    assert!(store.get_task("unacknowledged-task").is_none());

    store.upsert_task(RuntimeTaskLink::new_pending(
        "failed-task".to_owned(),
        "/tmp/failed".to_owned(),
        "Failed task".to_owned(),
    ));

    assert_eq!(
        store
            .index_file
            .lock()
            .expect("index signature lock should be available")
            .signature,
        signature_before
    );
    assert!(temporary_files(directory.path()).is_empty());
}

fn temporary_files(directory: &Path) -> Vec<PathBuf> {
    fs::read_dir(directory)
        .expect("temporary directory should be readable")
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(".index.json.") && name.ends_with(".tmp"))
        })
        .collect()
}

#[test]
fn shared_index_reload_preserves_process_local_execution_state() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    let owner_store = RuntimeWorkStore::new(index_path.clone());
    let peer_store = RuntimeWorkStore::new(index_path.clone());

    owner_store.upsert_task(RuntimeTaskLink::new_pending(
        "owner-task".to_owned(),
        "/tmp/owner".to_owned(),
        "Owner task".to_owned(),
    ));
    owner_store.update_task("owner-task", |task| {
        task.status = "running".to_owned();
        task.running = true;
        task.thread_status = "active".to_owned();
        task.turn_status = Some("inProgress".to_owned());
        task.runtime_handle["queuePosition"] = Value::from(2);
        task.runtime_handle["lastError"] = Value::from("temporary error");
        task.runtime_handle["lastErrorCode"] = Value::from("temporary_error");
        task.runtime_handle["collaborationMemberRuntimeProfiles"] = serde_json::json!([{
            "runtimePayload": {"executionRequest": {"model_config": {"api_key": "memory-only"}}}
        }]);
        task.runtime_handle["collaborationCoordinatorIdentity"] =
            serde_json::json!({"authToken":"memory-only-coordinator-token"});
    });
    peer_store.update_task("owner-task", |task| {
        task.title = "Updated owner task".to_owned();
        task.runtime_handle["modelSelection"] = serde_json::json!({"modelName": "gpt-5.6-sol"});
    });
    peer_store.upsert_task(RuntimeTaskLink::new_imported(
        "peer-task".to_owned(),
        "/tmp/peer".to_owned(),
        "Peer task".to_owned(),
        "codex".to_owned(),
        serde_json::json!({}),
        serde_json::json!({}),
    ));

    let owner_task = owner_store
        .get_task("owner-task")
        .expect("owner task should survive peer writes");
    assert_eq!(owner_task.title, "Updated owner task");
    assert!(owner_task.running);
    assert_eq!(owner_task.status, "running");
    assert_eq!(owner_task.thread_status, "active");
    assert_eq!(owner_task.turn_status.as_deref(), Some("inProgress"));
    assert_eq!(
        owner_task.runtime_handle["modelSelection"]["modelName"],
        Value::from("gpt-5.6-sol")
    );
    assert_eq!(owner_task.runtime_handle["queuePosition"], Value::from(2));
    assert_eq!(
        owner_task.runtime_handle["collaborationCoordinatorIdentity"]["authToken"],
        "memory-only-coordinator-token"
    );
    assert_eq!(
        owner_task.runtime_handle["lastError"],
        Value::from("temporary error")
    );
    assert_eq!(
        owner_task.runtime_handle["lastErrorCode"],
        Value::from("temporary_error")
    );
    assert_eq!(
        owner_task.runtime_handle["collaborationMemberRuntimeProfiles"][0]["runtimePayload"]
            ["executionRequest"]["model_config"]["api_key"],
        "memory-only"
    );

    let persisted: Value =
        serde_json::from_slice(&fs::read(&index_path).expect("shared index should be readable"))
            .expect("shared index should contain JSON");
    let persisted_owner = persisted["tasks"]["owner-task"]
        .as_object()
        .expect("owner task should be persisted");
    assert!(!persisted_owner.contains_key("running"));
    assert!(persisted_owner["runtime_handle"]
        .get("collaborationMemberRuntimeProfiles")
        .is_none());
    assert!(persisted_owner["runtime_handle"]
        .get("collaborationCoordinatorIdentity")
        .is_none());
    assert!(!persisted_owner.contains_key("status"));
    assert!(!persisted_owner.contains_key("thread_status"));
    assert!(!persisted_owner.contains_key("turn_status"));
    assert!(!persisted_owner.contains_key("completed_at"));
    assert_eq!(persisted_owner.get("archived"), Some(&Value::Bool(false)));
    assert_eq!(
        persisted_owner.get("recency_at"),
        Some(&Value::from(owner_task.recency_at))
    );
}

#[test]
fn native_snapshot_revision_covers_interaction_goal_and_model_metadata() {
    let directory = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(directory.path().join("index.json"));
    let mut task = RuntimeTaskLink::new_pending("task".into(), "/tmp/task".into(), "Task".into());
    crate::runtime_work::lifecycle::begin_native_request(&mut task);
    let initial = task.execution_state.clone().unwrap();
    store.upsert_task(task);
    let mut revision = initial.revision.clone();
    for status in [Some("waitingForUserInput"), Some("awaitingUserReply"), None] {
        let task = store
            .update_task("task", |task| {
                task.interaction_status = status.map(str::to_owned);
            })
            .unwrap();
        let state = task.execution_state.unwrap();
        assert!(state.revision.parse::<u128>().unwrap() > revision.parse::<u128>().unwrap());
        assert_eq!(state.phase, initial.phase);
        assert_eq!(state.native_sequence, initial.native_sequence);
        assert_eq!(state.updated_at, initial.updated_at);
        revision = state.revision;
    }
    for update in [0, 1] {
        let task = store
            .update_task("task", |task| {
                if update == 0 {
                    task.goal_status = Some("active".into());
                } else {
                    task.runtime_handle["modelSelection"] =
                        serde_json::json!({"modelName":"changed"});
                }
            })
            .unwrap();
        let state = task.execution_state.unwrap();
        assert!(state.revision.parse::<u128>().unwrap() > revision.parse::<u128>().unwrap());
        revision = state.revision;
    }
    let unchanged = store.update_task("task", |_| {}).unwrap();
    assert_eq!(unchanged.execution_state.unwrap().revision, revision);
}

#[test]
fn persistent_metadata_revision_survives_restart_without_inventing_native_execution_state() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(path.clone());
    let task = RuntimeTaskLink::new_pending("task".into(), "/tmp/task".into(), "Task".into());
    let updated_at = task.updated_at;
    let recency_at = task.recency_at;
    store.upsert_task(task);
    let first = store
        .update_task("task", |task| {
            task.runtime_handle["connectionEventSubscriptions"] =
                serde_json::json!([{"status":"armed","error_code":"connection_unavailable"}])
        })
        .unwrap();
    let revision = first.snapshot_revision.unwrap();
    let restarted = RuntimeWorkStore::new(path);
    let restored = restarted.get_task("task").unwrap();
    assert_eq!(
        restored.snapshot_revision.as_deref(),
        Some(revision.as_str())
    );
    assert!(restored.execution_state.is_none());
    let healthy = restarted
        .update_task("task", |task| {
            task.runtime_handle["connectionEventSubscriptions"][0]["error_code"] = Value::Null
        })
        .unwrap();
    assert!(
        healthy
            .snapshot_revision
            .as_ref()
            .unwrap()
            .parse::<u128>()
            .unwrap()
            > revision.parse::<u128>().unwrap()
    );
    assert!(healthy.execution_state.is_none());
    assert_eq!(healthy.updated_at, updated_at);
    assert_eq!(healthy.recency_at, recency_at);
    assert_eq!(
        super::super::response::local_task_json(healthy.clone())["snapshotRevision"],
        healthy.snapshot_revision.unwrap()
    );
}

#[test]
fn persistent_metadata_revision_never_regresses_when_the_saved_clock_is_ahead() {
    let directory = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(directory.path().join("index.json"));
    let mut task = RuntimeTaskLink::new_pending("task".into(), "/tmp/task".into(), "Task".into());
    task.snapshot_revision = Some((u64::MAX - 10).to_string());
    store.upsert_task(task);
    let changed = store
        .update_task("task", |task| {
            task.runtime_handle["connectionEventSubscriptions"] = serde_json::json!([])
        })
        .unwrap();
    assert_eq!(changed.snapshot_revision, Some((u64::MAX - 9).to_string()));
    assert_eq!(
        store.update_task("task", |_| {}).unwrap().snapshot_revision,
        changed.snapshot_revision
    );
}

#[test]
fn transactional_metadata_updates_advance_the_same_durable_snapshot_revision() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(path.clone());
    store.upsert_task(RuntimeTaskLink::new_pending(
        "task".into(),
        "/tmp/task".into(),
        "Task".into(),
    ));
    let before = store.get_task("task").unwrap().snapshot_revision.unwrap();
    let changed = store
        .try_update_task("task", |task| {
            task.runtime_handle["changeRequests"] =
                serde_json::json!([{"url":"https://github.com/org/repo/pull/1"}])
        })
        .unwrap()
        .unwrap();
    assert!(
        changed
            .snapshot_revision
            .as_ref()
            .unwrap()
            .parse::<u128>()
            .unwrap()
            > before.parse::<u128>().unwrap()
    );
    let restarted = RuntimeWorkStore::new(path).get_task("task").unwrap();
    assert_eq!(restarted.snapshot_revision, changed.snapshot_revision);
    assert_eq!(
        restarted.runtime_handle["changeRequests"],
        changed.runtime_handle["changeRequests"]
    );
    assert!(restarted.execution_state.is_none());
}

#[test]
fn conditional_durable_update_skips_an_already_recorded_segment_boundary() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(path.clone());
    store.upsert_task(RuntimeTaskLink {
        local_task_id: "task".into(),
        thread_id: Some("first".into()),
        ..Default::default()
    });
    let needs_boundary = |task: &RuntimeTaskLink| {
        !crate::runtime_work::conversation_sessions::has_rollout_boundary(task)
    };
    let first = store
        .try_update_task_when("task", needs_boundary, |task| {
            task.runtime_handle[ROLLOUT_OBSERVATION] =
                serde_json::json!({"threadId":"first","bytes":400});
        })
        .unwrap();
    assert!(first.is_some());

    let writes = store.write_attempts.load(Ordering::Relaxed);
    let duplicate = store
        .try_update_task_when("task", needs_boundary, |_| {
            panic!("the conditional updater must only run on the first measurement")
        })
        .unwrap();
    assert!(duplicate.is_none());
    assert_eq!(store.write_attempts.load(Ordering::Relaxed), writes);
    assert_eq!(
        RuntimeWorkStore::new(path)
            .get_task("task")
            .unwrap()
            .runtime_handle[ROLLOUT_OBSERVATION]["bytes"],
        400
    );
}

#[test]
fn failed_transactional_update_keeps_the_original_task() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(path.clone());
    store.upsert_task(RuntimeTaskLink::new_pending(
        "task".into(),
        "/tmp/original".into(),
        "Task".into(),
    ));
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    // Keep the loaded task so the failure occurs at atomic replacement.
    store.update_index_signature();

    let result = store.try_update_task("task", |task| {
        task.workspace_path = "/tmp/updated".into();
    });
    assert!(result.is_err());
    assert_eq!(
        store.get_task("task").unwrap().workspace_path,
        "/tmp/original"
    );
}

#[test]
fn persisted_archive_metadata_restores_without_task_status_fields() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(index_path.clone());
    let mut archived = RuntimeTaskLink::new_imported(
        "archived-task".to_owned(),
        "/tmp/archived".to_owned(),
        "Archived task".to_owned(),
        "codex".to_owned(),
        serde_json::json!({}),
        serde_json::json!({}),
    );
    archived.status = "archived".to_owned();

    store.upsert_task(archived);

    let restored = RuntimeWorkStore::new(index_path)
        .get_task("archived-task")
        .expect("archived task should be restored");
    assert_eq!(restored.status, "archived");
    assert!(!restored.running);
    assert_eq!(restored.thread_status, "notLoaded");
    assert_eq!(restored.turn_status, None);
}

#[test]
fn persisted_project_context_restores_with_task_metadata() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(index_path.clone());
    let mut task = RuntimeTaskLink::new_pending(
        "project-context-task".to_owned(),
        "/tmp/project-context".to_owned(),
        "Project context".to_owned(),
    );
    task.project_instructions = "Follow the project instructions".to_owned();
    task.project_plugin_ids = vec!["plugin-a".to_owned(), "plugin-b".to_owned()];

    store.upsert_task(task);

    let restored = RuntimeWorkStore::new(index_path)
        .get_task("project-context-task")
        .expect("project context task should be restored");
    assert_eq!(
        restored.project_instructions,
        "Follow the project instructions"
    );
    assert_eq!(
        restored.project_plugin_ids,
        vec!["plugin-a".to_owned(), "plugin-b".to_owned()]
    );
}

#[test]
fn terminal_turn_status_is_not_persisted() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(index_path.clone());
    let mut completed = RuntimeTaskLink::new_imported(
        "completed-task".to_owned(),
        "/tmp/completed".to_owned(),
        "Completed task".to_owned(),
        "codex".to_owned(),
        serde_json::json!({}),
        serde_json::json!({}),
    );
    completed.status = "done".to_owned();
    completed.turn_status = Some("completed".to_owned());
    completed.completed_at = Some(1_780_000_000_000);
    completed.runtime_handle = serde_json::json!({
        "queuePosition": 1,
        "lastError": "transient",
        "lastErrorCode": "transient_error",
        "messages": [{"id": "cached-message"}],
        "completedTranscriptMessages": [{"id": "completed-message"}],
        "completedTranscriptThreadId": "thread-1",
        "transcriptSnapshotMessages": [{"id": "snapshot-message"}],
        "transcriptSnapshotThreadId": "thread-1",
        "cloudCollaborationRound": {
            "round_id": "round-1",
            "assignments": [
                {
                    "assignment_id": "assignment-1",
                    "assignee_type": "agent",
                    "assignee_id": "agent-1",
                    "task_title": "Collect evidence"
                }
            ],
            "human_assignment_ids": ["ISSUE-HUMAN-1"]
        },
        "modelSelection": {"modelName": "gpt-5.6-sol"},
        "wegentTeam": {
            "id": 7,
            "agent_config": {"api_key": "must-not-persist"}
        },
        "teamExecutionProfile": {"agent_config": {"api_key": "must-not-persist"}}
    });

    store.upsert_task(completed);

    let persisted: Value =
        serde_json::from_slice(&fs::read(&index_path).expect("index should be readable"))
            .expect("index should contain JSON");
    let task = persisted["tasks"]["completed-task"]
        .as_object()
        .expect("completed task should be persisted");
    assert!(!task.contains_key("status"));
    assert!(!task.contains_key("running"));
    assert!(!task.contains_key("thread_status"));
    assert!(!task.contains_key("turn_status"));
    assert!(!task.contains_key("completed_at"));
    assert!(task["runtime_handle"].get("queuePosition").is_none());
    assert!(task["runtime_handle"].get("lastError").is_none());
    assert!(task["runtime_handle"].get("lastErrorCode").is_none());
    assert!(task["runtime_handle"].get("messages").is_none());
    assert!(task["runtime_handle"]
        .get("completedTranscriptMessages")
        .is_none());
    assert!(task["runtime_handle"]
        .get("completedTranscriptThreadId")
        .is_none());
    assert!(task["runtime_handle"]
        .get("transcriptSnapshotMessages")
        .is_none());
    assert!(task["runtime_handle"]
        .get("transcriptSnapshotThreadId")
        .is_none());
    assert_eq!(
        task["runtime_handle"]["modelSelection"]["modelName"],
        "gpt-5.6-sol"
    );
    assert_eq!(
        task["runtime_handle"]["cloudCollaborationRound"]["round_id"],
        "round-1"
    );
    assert_eq!(task["runtime_handle"]["wegentTeam"]["id"], 7);
    assert!(task["runtime_handle"]["wegentTeam"]
        .get("agent_config")
        .is_none());
    assert!(task["runtime_handle"].get("teamExecutionProfile").is_none());

    let restored = RuntimeWorkStore::new(index_path)
        .get_task("completed-task")
        .expect("completed task should be restored");
    assert!(!restored.running);
    assert_eq!(restored.status, "active");
    assert_eq!(restored.thread_status, "notLoaded");
    assert_eq!(restored.turn_status, None);
    assert_eq!(restored.completed_at, None);
    assert!(restored.runtime_handle.get("queuePosition").is_none());
    assert!(restored.runtime_handle.get("lastError").is_none());
    assert_eq!(
        restored.runtime_handle["cloudCollaborationRound"]["human_assignment_ids"][0],
        "ISSUE-HUMAN-1"
    );
}

#[test]
fn startup_migrates_legacy_runtime_handle_payloads() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    fs::write(
        &index_path,
        serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "tasks": {
                "legacy-task": {
                    "local_task_id": "legacy-task",
                    "runtime_handle": {
                        "modelSelection": {"modelName": "gpt-5.6-sol"},
                        "messages": [{"id": "cached-message"}],
                        "completedTranscriptMessages": [{"id": "completed-message"}],
                        "transcriptSnapshotMessages": [{"id": "snapshot-message"}]
                    }
                }
            },
            "workspaces": {}
        }))
        .expect("legacy index should serialize"),
    )
    .expect("legacy index should be written");

    let store = RuntimeWorkStore::new(index_path.clone());

    let restored = store
        .get_task("legacy-task")
        .expect("legacy task should be restored");
    assert_eq!(
        restored.runtime_handle["modelSelection"]["modelName"],
        "gpt-5.6-sol"
    );
    assert!(restored.runtime_handle.get("messages").is_none());
    assert!(restored
        .runtime_handle
        .get("completedTranscriptMessages")
        .is_none());
    assert!(restored
        .runtime_handle
        .get("transcriptSnapshotMessages")
        .is_none());

    let migrated: Value =
        serde_json::from_slice(&fs::read(index_path).expect("index should be readable"))
            .expect("index should contain JSON");
    let runtime_handle = &migrated["tasks"]["legacy-task"]["runtime_handle"];
    assert_eq!(runtime_handle["modelSelection"]["modelName"], "gpt-5.6-sol");
    assert!(runtime_handle.get("messages").is_none());
    assert!(runtime_handle.get("completedTranscriptMessages").is_none());
    assert!(runtime_handle.get("transcriptSnapshotMessages").is_none());
}

#[test]
fn transient_runtime_updates_do_not_rewrite_the_index() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(index_path);
    store.upsert_task(RuntimeTaskLink::new_pending(
        "runtime-task".to_owned(),
        "/tmp/runtime-task".to_owned(),
        "Runtime task".to_owned(),
    ));
    let writes_after_create = store.write_attempts.load(Ordering::Relaxed);

    store.update_task("runtime-task", |task| {
        task.status = "running".to_owned();
        task.running = true;
        task.updated_at += 1;
        task.runtime_handle["messages"] = serde_json::json!([{"id": "streaming-message"}]);
        task.runtime_handle["transcriptSnapshotMessages"] =
            serde_json::json!([{"id": "snapshot-message"}]);
    });

    assert_eq!(
        store.write_attempts.load(Ordering::Relaxed),
        writes_after_create
    );

    store.update_task("runtime-task", |task| {
        task.runtime_handle["modelSelection"] = serde_json::json!({"modelName": "gpt-5.6-sol"});
    });
    assert_eq!(
        store.write_attempts.load(Ordering::Relaxed),
        writes_after_create + 1
    );
}

#[test]
fn legacy_archived_status_is_migrated_at_the_deserialization_boundary() {
    let directory = tempfile::tempdir().expect("temporary directory should be created");
    let index_path = directory.path().join("index.json");
    fs::write(
        &index_path,
        serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "tasks": {
                "legacy-task": {
                    "local_task_id": "legacy-task",
                    "status": "archived"
                }
            },
            "workspaces": {}
        }))
        .expect("legacy index should serialize"),
    )
    .expect("legacy index should be written");

    let store = RuntimeWorkStore::new(index_path.clone());
    let restored = store
        .get_task("legacy-task")
        .expect("legacy archived task should be restored");
    assert_eq!(restored.status, "archived");

    store.update_task("legacy-task", |_| {});
    let persisted: Value =
        serde_json::from_slice(&fs::read(index_path).expect("index should be readable"))
            .expect("index should contain JSON");
    let task = persisted["tasks"]["legacy-task"]
        .as_object()
        .expect("legacy task should be rewritten as metadata");
    assert_eq!(task.get("archived"), Some(&Value::Bool(true)));
    assert!(!task.contains_key("status"));
}

#[test]
fn claude_history_and_outcome_survive_restart_and_peer_writes() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(path.clone());
    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "claude-1".into(),
        "/tmp/project".into(),
        "Task".into(),
        "claude_code",
    );
    task.status = "done".into();
    task.turn_status = Some("completed".into());
    task.completed_at = Some(1234);
    task.runtime_handle["messages"] = serde_json::json!([
        {"id":"user-1","role":"user","content":"request","turnId":"turn-1"},
        {"id":"assistant-1","role":"assistant","content":"answer","turnId":"turn-1", "status":"done", "blocks":[{"id":"tool-1","type":"tool","tool_output":"output"}]}
    ]);
    store.upsert_task(task.clone());
    let peer = RuntimeWorkStore::new(path.clone());
    peer.update_task("claude-1", |task| task.title = "Renamed".into());
    let reloaded = RuntimeWorkStore::new(path).get_task("claude-1").unwrap();
    assert_eq!(
        reloaded.runtime_handle["messages"],
        task.runtime_handle["messages"]
    );
    assert_eq!(reloaded.status, "done");
    assert_eq!(reloaded.turn_status.as_deref(), Some("completed"));
    assert_eq!(reloaded.completed_at, Some(1234));
    assert!(!reloaded.running);
    assert_eq!(
        store.get_task("claude-1").unwrap().runtime_handle["messages"],
        task.runtime_handle["messages"]
    );
}

#[test]
fn claude_restart_never_resurrects_a_running_process() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(path.clone());
    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "claude-1".into(),
        "/tmp/project".into(),
        "Task".into(),
        "claude_code",
    );
    task.status = "running".into();
    task.running = true;
    store.upsert_task(task);
    let restored = RuntimeWorkStore::new(path).get_task("claude-1").unwrap();
    assert_eq!(restored.status, "interrupted");
    assert!(!restored.running);
    assert_eq!(restored.completed_at, None);
}

#[test]
fn codex_restart_keeps_async_questions_and_drops_native_input_waits() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(path.clone());
    for status in ["waitingForUserInput", "awaitingUserReply"] {
        let mut task =
            RuntimeTaskLink::new_pending(status.into(), "/tmp/task".into(), "Task".into());
        task.interaction_status = Some(status.into());
        store.upsert_task(task);
    }
    let restored = RuntimeWorkStore::new(path);
    for (id, expected) in [
        ("waitingForUserInput", None),
        ("awaitingUserReply", Some("awaitingUserReply")),
    ] {
        assert_eq!(
            restored.get_task(id).unwrap().interaction_status.as_deref(),
            expected
        );
    }
}

#[test]
fn codex_terminal_turn_survives_cold_store_without_native_liveness() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("index.json");
    let store = RuntimeWorkStore::new(path.clone());
    let mut task = RuntimeTaskLink::new_pending("task".into(), "/tmp/task".into(), "Task".into());
    task.runtime = "codex".into();
    task.status = "done".into();
    task.turn_status = Some("completed".into());
    task.completed_at = Some(1234);
    task.runtime_handle["lastTurnId"] = serde_json::json!("finished-turn");
    store.upsert_task(task);
    let restored = RuntimeWorkStore::new(path.clone())
        .get_task("task")
        .unwrap();
    assert_eq!(restored.status, "done");
    assert_eq!(restored.turn_status.as_deref(), Some("completed"));
    assert_eq!(restored.completed_at, Some(1234));
    assert!(!restored.running);
    assert!(restored.execution_state.is_none());

    for queued in [false, true] {
        store.update_task("task", |task| {
            task.execution_state = None;
            task.running = false;
            task.status = "done".into();
            task.completed_at = Some(1234);
            if queued {
                crate::runtime_work::lifecycle::queue_native_execution(task, 1, false);
            } else {
                crate::runtime_work::lifecycle::begin_native_request(task);
            }
        });
        let restarted = RuntimeWorkStore::new(path.clone())
            .get_task("task")
            .unwrap();
        assert_ne!(restarted.status, "done");
        assert!(restarted.completed_at.is_none());
        assert!(restarted.execution_state.is_none());
    }
}

#[test]
fn codex_terminal_fact_cannot_restore_another_turn_or_active_native_request() {
    let mut task = RuntimeTaskLink::new_pending("task".into(), "/tmp/task".into(), "Task".into());
    task.runtime = "codex".into();
    task.status = "done".into();
    task.completed_at = Some(1234);
    task.runtime_handle["lastTurnId"] = serde_json::json!("old-turn");
    let terminal = PersistedLocalExecution::from_runtime(&task).unwrap();
    task.status = "active".into();
    task.completed_at = None;
    task.runtime_handle["lastTurnId"] = serde_json::json!("new-turn");
    terminal.clone().restore(&mut task);
    assert_eq!(task.status, "active");
    assert!(task.completed_at.is_none());
    task.status = "running".into();
    task.running = true;
    assert!(PersistedLocalExecution::from_runtime(&task).is_none());
    task.status = "queued".into();
    task.running = false;
    assert!(PersistedLocalExecution::from_runtime(&task).is_none());
    task.runtime_handle["lastTurnId"] = serde_json::json!("old-turn");
    crate::runtime_work::lifecycle::queue_native_execution(&mut task, 1, false);
    terminal.restore(&mut task);
    assert_eq!(task.status, "queued");
    assert!(task.completed_at.is_none());
}

#[test]
fn task_list_does_not_wait_for_telemetry_database_writes() {
    use crate::task_runtime::LocalTaskStore;
    use std::sync::mpsc;
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("tasks.sqlite");
    let facts = LocalTaskStore::open(&path).unwrap();
    facts.configure_stand_in_telemetry(7, true, None).unwrap();
    let store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    let mut task = RuntimeTaskLink::new_pending("task".into(), "".into(), "".into());
    task.runtime_handle =
        serde_json::json!({"origin": {"initiatedBy":"stand_in_identity", "userId":7}});
    store.upsert_task(task);
    store.set_telemetry_path(path.clone());
    let mut writer = rusqlite::Connection::open(path).unwrap();
    let transaction = writer
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap();
    let updater = store.clone();
    let (started_tx, started_rx) = mpsc::channel();
    let update = std::thread::spawn(move || {
        updater.update_task("task", |task| {
            task.running = true;
            task.status = "running".into();
            started_tx.send(()).unwrap();
        });
    });
    started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let (read_tx, read_rx) = mpsc::channel();
    let reader =
        std::thread::spawn(move || read_tx.send(store.list_task_summaries(false)).unwrap());
    let result = read_rx.recv_timeout(Duration::from_secs(2));
    transaction.rollback().unwrap();
    update.join().unwrap();
    reader.join().unwrap();
    let tasks = result.expect("task list waited for telemetry persistence");
    assert_eq!(tasks.len(), 1);
    assert!(tasks[0].running);
    assert_eq!(
        facts.list_stand_in_telemetry(7).unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn pending_sqlite_turn_write_leaves_other_conversations_readable() {
    use std::sync::mpsc;
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::open_device(
        root.path().join("index.json"),
        &root.path().join("tasks.sqlite"),
        true,
    );
    for id in ["writing", "reading"] {
        store
            .try_upsert_task(RuntimeTaskLink::new_pending(
                id.into(),
                String::new(),
                id.into(),
            ))
            .unwrap();
    }
    let bulk = store.sqlite_writer().unwrap().unwrap();
    let (start, started) = mpsc::channel();
    let writer = store.clone();
    let pending = std::thread::spawn(move || {
        start.send(()).unwrap();
        writer.update_task_metadata("writing", |task| task.title = "updated".into())
    });
    started.recv_timeout(Duration::from_secs(2)).unwrap();
    let (send, read) = mpsc::channel();
    let reader = store.clone();
    let reading = std::thread::spawn(move || {
        send.send(reader.task_overview("reading").unwrap().title)
            .unwrap();
    });
    let title = read.recv_timeout(Duration::from_secs(2));
    let waiting = !pending.is_finished();
    drop(bulk);
    reading.join().unwrap();
    pending.join().unwrap().unwrap();
    assert_eq!(
        title.expect("reader waited for a different task's writer"),
        "reading"
    );
    assert!(waiting);
    assert_eq!(store.task_overview("writing").unwrap().title, "updated");
}

#[test]
fn unchanged_task_list_does_not_wait_for_the_persistence_lock() {
    use std::sync::mpsc;
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    store.upsert_task(RuntimeTaskLink::new_pending(
        "task".into(),
        "".into(),
        "".into(),
    ));
    let persistence = store.write_lock.lock().unwrap();
    let reader = store.clone();
    let (sender, receiver) = mpsc::channel();
    let thread =
        std::thread::spawn(move || sender.send(reader.list_task_summaries(false)).unwrap());
    let result = receiver.recv_timeout(Duration::from_secs(2));
    drop(persistence);
    thread.join().unwrap();
    assert_eq!(
        result
            .expect("unchanged startup list waited for persistence")
            .len(),
        1
    );
}

#[test]
fn native_task_lookup_tracks_alias_changes_and_rekeys() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("index.json");
    let store = RuntimeWorkStore::new(path.clone());
    let mut task =
        RuntimeTaskLink::new_pending("task".into(), "/tmp/workspace".into(), "Task".into());
    task.runtime = "acp".into();
    task.thread_id = Some("thread".into());
    task.runtime_handle["executorSession"] = serde_json::json!({"sessionId":"session"});
    store.upsert_task(task);

    assert_eq!(store.canonical_local_task_id("thread"), "task");
    assert_eq!(store.canonical_local_task_id("session"), "task");
    store
        .try_update_task("task", |task| {
            task.thread_id = Some("renamed-thread".into());
        })
        .unwrap()
        .unwrap();
    assert!(store.find_summary_by_thread_id("thread").is_none());

    let restarted = RuntimeWorkStore::new(path);
    assert_eq!(restarted.canonical_local_task_id("session"), "task");
    restarted
        .rekey_task_when(
            "task",
            "rekeyed-task",
            |_| true,
            |task| {
                task.runtime_handle["executorSession"]["sessionId"] =
                    serde_json::json!("new-session");
            },
        )
        .unwrap();
    assert_eq!(store.canonical_local_task_id("new-session"), "rekeyed-task");
    assert_eq!(
        store.canonical_local_task_id("renamed-thread"),
        "rekeyed-task"
    );
    assert!(store.find_summary_by_thread_id("session").is_none());

    restarted.delete_task("rekeyed-task").unwrap();
    assert!(store.find_summary_by_thread_id("new-session").is_none());
}

#[test]
fn supervision_candidates_follow_enable_archive_and_recovery() {
    let root = tempfile::tempdir().unwrap();
    let index = root.path().join("index.json");
    let store = RuntimeWorkStore::new(index.clone());
    for id in ["ordinary", "supervised"] {
        store.upsert_task(RuntimeTaskLink::new_pending(
            id.into(),
            "/tmp/workspace".into(),
            id.into(),
        ));
    }
    let supervisor = serde_json::from_value(serde_json::json!({
        "mode":"auto", "status":"active", "instructions":"", "suggestions":[]
    }))
    .unwrap();

    assert!(store.supervised_task_summaries().is_empty());
    store.update_task_without_snapshot("supervised", |task| {
        task.supervisor = Some(supervisor);
    });
    assert_eq!(
        store.supervised_task_summaries()[0].local_task_id,
        "supervised"
    );
    let reopened = RuntimeWorkStore::new(index);
    assert_eq!(reopened.supervised_task_summaries().len(), 1);
    reopened
        .try_update_task("supervised", |task| task.status = "archived".into())
        .unwrap()
        .unwrap();
    assert!(reopened.supervised_task_summaries().is_empty());
}

#[test]
fn manual_review_stays_out_of_the_pre_trigger_scheduler() {
    let root = tempfile::tempdir().unwrap();
    let index = root.path().join("index.json");
    let database = root.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(index.clone(), &database, true);
    let mut task = RuntimeTaskLink::new_pending(
        "task".into(),
        root.path().display().to_string(),
        "Draft".into(),
    );
    task.thread_id = Some("thread".into());
    task.supervisor = Some(crate::runtime_work::response::RuntimeSupervisorState {
        trigger_mode: crate::runtime_work::supervisor_review::TRIGGER_MODE_MANUAL.into(),
        ..Default::default()
    });
    store.try_upsert_task(task).unwrap();

    // Older schedulers pick up every enabled supervisor without checking its trigger.
    let db = rusqlite::Connection::open(&database).unwrap();
    let bytes: Vec<u8> = db
        .query_row(
            "SELECT metadata FROM runtime_work_tasks WHERE task_id='task'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let legacy: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(legacy["thread_id"], "thread");
    assert!(legacy["supervisor"].is_null() || legacy["supervisor"]["status"] == "disabled");
    let reopened = RuntimeWorkStore::open_device(index, &database, false);
    assert!(reopened.due_supervised_task_ids(i64::MAX).is_empty());
    let restored = reopened.get_task("task").unwrap().supervisor.unwrap();
    assert_eq!(restored.trigger_mode, "manual");
    assert_eq!(restored.status, "active");
}

#[test]
fn claude_atomic_outcome_commits_session_and_reply_together() {
    use serde_json::json;

    let home = tempfile::tempdir().unwrap();
    let index = home.path().join("index.json");
    let database = home.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(index.clone(), &database, true);
    assert!(!store.uses_legacy_storage());
    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        ".".into(),
        "Task".into(),
        "claude_code",
    );
    task.runtime_handle["executorSession"] = json!({"sessionId":"original"});
    store.upsert_task(task);
    let peer = RuntimeWorkStore::open_device(index.clone(), &database, false);
    let db = rusqlite::Connection::open(&database).unwrap();
    let generation = || {
        db.query_row("SELECT generation FROM runtime_work_import", [], |row| {
            row.get::<_, u64>(0)
        })
        .unwrap()
    };
    let before = generation();
    let reply = json!({"id":"task:assistant:reply","role":"assistant","turnId":"reply"});
    let write = |session| {
        store.record_shell_outcome_if(
            "task",
            "reply",
            reply.clone(),
            101,
            Some(PortableTurnStatus::Completed),
            None,
            |_| true,
            |task| {
                assert!(task.runtime_handle.get("messages").is_none());
                task.runtime_handle["executorSession"] = json!({"sessionId":session});
            },
        )
    };
    for table in ["runtime_work_messages", "runtime_work_turn_changes"] {
        db.execute_batch(&format!(
            "CREATE TRIGGER reject_outcome BEFORE INSERT ON {table}
             BEGIN SELECT RAISE(ABORT, 'fixture rejected outcome write'); END;"
        ))
        .unwrap();
        assert!(write("uncommitted").is_err());
        assert_eq!(generation(), before);
        let unchanged = peer.get_task("task").unwrap();
        assert_eq!(
            unchanged.runtime_handle["executorSession"]["sessionId"],
            "original"
        );
        assert!(unchanged.runtime_handle["messages"].is_null());
        assert_eq!(
            peer.portable_turn("task", "reply").unwrap().unwrap()["status"],
            "not_committed",
        );
        db.execute_batch("DROP TRIGGER reject_outcome").unwrap();
    }

    assert!(write("confirmed").unwrap().is_some());
    assert_eq!(generation(), before + 1);
    let committed = peer.get_task("task").unwrap();
    assert_eq!(
        committed.runtime_handle["executorSession"]["sessionId"],
        "confirmed"
    );
    assert_eq!(committed.runtime_handle["messages"], json!([reply]));
    assert_eq!(
        peer.portable_turn("task", "reply").unwrap().unwrap()["status"],
        "completed",
    );

    assert!(write("replayed").is_ok());
    assert_eq!(generation(), before + 1);
    let reopened = RuntimeWorkStore::open_device(index, &database, false);
    let restored = reopened.get_task("task").unwrap();
    assert_eq!(
        restored.runtime_handle["executorSession"]["sessionId"],
        "confirmed"
    );
    assert_eq!(restored.runtime_handle["messages"], json!([reply]));
}

#[test]
fn migrated_device_writes_task_rows_and_reads_legacy_export_after_restart() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("runtime-work/index.json");
    let database = home.path().join("data/tasks.sqlite");
    let old = RuntimeWorkStore::new(legacy.clone());
    let mut task =
        RuntimeTaskLink::new_pending("task".into(), "/tmp/workspace".into(), "Task".into());
    task.runtime = "acp".into();
    task.runtime_handle["executorSession"] = serde_json::json!({"sessionId":"before"});
    task.runtime_handle["messages"] = serde_json::json!([{"role":"user", "turnId":"old"}]);
    old.upsert_task(task);
    let original = fs::read(&legacy).unwrap();
    drop(old);
    runtime_work_storage_command("migrate", home.path(), None).unwrap();

    let owner = RuntimeWorkStore::open_device(legacy.clone(), &database, false);
    let peer = RuntimeWorkStore::open_device(legacy.clone(), &database, false);
    owner
        .try_update_task_with_transcript("task", |task| {
            task.runtime_handle["executorSession"]["sessionId"] = serde_json::json!("after");
            task.runtime_handle["messages"]
                .as_array_mut()
                .unwrap()
                .push(serde_json::json!({"role":"assistant", "turnId":"next"}));
        })
        .unwrap()
        .unwrap();
    assert_eq!(peer.canonical_local_task_id("after"), "task");
    let message = serde_json::json!({"id":"turn-2:assistant","role":"assistant","turnId":"turn-2"});
    let sql = rusqlite::Connection::open(&database).unwrap();
    sql.execute_batch(
        "CREATE TRIGGER keep_existing_messages BEFORE DELETE ON runtime_work_messages
         BEGIN SELECT RAISE(ABORT, 'append must not replace existing transcript rows'); END;",
    )
    .unwrap();
    let presentation = serde_json::json!({"clientUserMessageId":"command-2","turnId":"turn-2","content":"Presentation"});
    owner
        .record_shell_message(
            "task",
            "turn-2",
            Some(message.clone()),
            Some(presentation.clone()),
            |task| {
                assert!(task.runtime_handle.get("messages").is_none());
                assert!(task
                    .runtime_handle
                    .get("userMessagePresentations")
                    .is_none());
                task.title = "Committed turn".into();
            },
        )
        .unwrap();
    owner
        .record_shell_message("task", "turn-2", Some(message), None, |task| {
            task.title = "Duplicate turn".into();
        })
        .unwrap();
    assert_eq!(peer.get_task("task").unwrap().title, "Committed turn");
    assert_eq!(
        peer.read_indexed_task("task", |task, index| index
            .has_bound_client(&task.runtime_handle, "command-2")),
        Some(true)
    );
    assert_eq!(
        peer.get_task("task").unwrap().runtime_handle["userMessagePresentations"][0],
        presentation
    );
    assert_eq!(
        sql.query_row(
            "SELECT count(*) FROM runtime_work_messages WHERE task_id = 'task' AND turn_id = 'turn-2'",
            [],
            |row| row.get::<_, u64>(0),
        ).unwrap(),
        1,
    );
    sql.execute_batch("DROP TRIGGER keep_existing_messages")
        .unwrap();
    drop(owner);

    let restarted = RuntimeWorkStore::open_device(legacy.clone(), &database, false);
    let loaded = restarted.get_task("task").unwrap();
    assert_eq!(loaded.runtime_handle["messages"][0]["turnId"], "old");
    assert_eq!(loaded.runtime_handle["messages"][1]["turnId"], "next");
    assert_eq!(loaded.runtime_handle["messages"][2]["turnId"], "turn-2");
    assert_eq!(fs::read(&legacy).unwrap(), original);
    let export = home.path().join("export.json");
    runtime_work_storage_command("export", home.path(), Some(&export)).unwrap();
    let compatibility = RuntimeWorkStore::new(export);
    assert_eq!(
        compatibility.get_task("task").unwrap().runtime_handle["messages"],
        loaded.runtime_handle["messages"]
    );
    restarted.delete_task("task").unwrap();
    assert!(peer.get_task("task").is_none());
    assert_eq!(fs::read(&legacy).unwrap(), original);
}

#[test]
fn schema_three_fresh_store_uses_sqlite_and_keeps_existing_unmigrated_index_untouched() {
    let fresh = tempfile::tempdir().unwrap();
    let fresh_home = fresh.path();
    let fresh_index = fresh_home.join("runtime-work/index.json");
    let fresh_db = fresh_home.join("data/tasks.sqlite");
    let fresh_store = RuntimeWorkStore::open_device(fresh_index.clone(), &fresh_db, true);
    fresh_store
        .try_upsert_task(RuntimeTaskLink::new_pending(
            "task".into(),
            "/tmp/workspace".into(),
            "Fresh task".into(),
        ))
        .unwrap();
    assert!(!fresh_index.exists());
    assert!(fresh_db.is_file());
    let fresh_restarted = RuntimeWorkStore::open_device(fresh_index, &fresh_db, true);
    assert_eq!(
        fresh_restarted.get_task("task").unwrap().title,
        "Fresh task"
    );

    let old = tempfile::tempdir().unwrap();
    let old_home = old.path();
    let old_index = old_home.join("runtime-work/index.json");
    let old_db = old_home.join("data/tasks.sqlite");
    RuntimeWorkStore::new(old_index.clone()).upsert_task(RuntimeTaskLink::new_pending(
        "task".into(),
        "/tmp/workspace".into(),
        "Existing task".into(),
    ));
    let before = fs::read(&old_index).unwrap();
    let old_store = RuntimeWorkStore::open_device(old_index.clone(), &old_db, true);
    assert_eq!(old_store.get_task("task").unwrap().title, "Existing task");
    assert_eq!(fs::read(&old_index).unwrap(), before);
    assert!(!old_db.exists());
}

#[test]
fn binding_an_opening_prompt_writes_only_that_presentation() {
    use crate::runtime_work::runtime_handle_messages::bind_runtime_handle_user_message_presentation_to_turn;
    use serde_json::json;

    let mut writes = Vec::new();
    for size in [2, 64, 8192] {
        let root = tempfile::tempdir().unwrap();
        let legacy = root.path().join("index.json");
        let database = root.path().join("tasks.sqlite");
        let store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
        let mut task = RuntimeTaskLink::new_pending("task".into(), "".into(), "Task".into());
        task.runtime_handle["userMessagePresentations"] = Value::Array(
            (0..size)
                .map(|i| json!({"clientUserMessageId":format!("user-{i}"),"content":"Same text"}))
                .collect(),
        );
        store.try_upsert_task(task).unwrap();
        let db = rusqlite::Connection::open(&database).unwrap();
        db.execute_batch(
            "CREATE TABLE writes(ordinal INTEGER);
            CREATE TRIGGER count_updated AFTER UPDATE ON runtime_work_presentations
                BEGIN INSERT INTO writes VALUES(new.ordinal); END;
            CREATE TRIGGER count_deleted AFTER DELETE ON runtime_work_presentations
                BEGIN INSERT INTO writes VALUES(old.ordinal); END;
            CREATE TRIGGER count_inserted AFTER INSERT ON runtime_work_presentations
                BEGIN INSERT INTO writes VALUES(new.ordinal); END;",
        )
        .unwrap();
        let last = size - 1;
        let client_id = format!("user-{last}");
        for _ in 0..2 {
            let snapshot = store
                .update_native_prompt(
                    "task",
                    Some(&client_id),
                    |task| {
                        assert_eq!(
                            task.runtime_handle["userMessagePresentations"]
                                .as_array()
                                .unwrap()
                                .len(),
                            1
                        );
                        bind_runtime_handle_user_message_presentation_to_turn(
                            &mut task.runtime_handle,
                            &client_id,
                            "turn",
                            Some("thread"),
                        );
                    },
                    Clone::clone,
                )
                .unwrap();
            assert_eq!(
                snapshot.runtime_handle["userMessagePresentations"][0]["turnId"],
                "turn"
            );
        }
        if size == 2 {
            db.execute_batch(
                "CREATE TRIGGER reject_second BEFORE UPDATE ON runtime_work_presentations
                 WHEN old.ordinal = 1 BEGIN SELECT RAISE(ABORT, 'reject binding'); END;",
            )
            .unwrap();
            assert!(store
                .update_native_prompt(
                    "task",
                    Some(&client_id),
                    |task| {
                        task.runtime_handle["userMessagePresentations"][0]["turnId"] =
                            json!("rejected");
                    },
                    |_| ()
                )
                .is_none());
            assert_eq!(
                store.get_task("task").unwrap().runtime_handle["userMessagePresentations"][last]
                    ["turnId"],
                "turn"
            );
            let failed = store.try_update_task_with_transcript("task", |task| {
                task.runtime_handle["userMessagePresentations"][0]["turnId"] = json!("new-first");
                task.runtime_handle["userMessagePresentations"][1]["turnId"] = json!("new-last");
            });
            assert!(failed.unwrap_err().to_string().contains("reject binding"));
            assert!(
                store.get_task("task").unwrap().runtime_handle["userMessagePresentations"][0]
                    .get("turnId")
                    .is_none()
            );
        }
        assert_eq!(
            store.read_indexed_task("task", |task, index| {
                index.has_bound_client(&task.runtime_handle, &client_id)
                    && index
                        .matching(Some("thread"), &["turn"].into(), &Default::default())
                        .into_iter()
                        .eq([last])
                    && index
                        .matching(Some("thread"), &["rejected"].into(), &Default::default())
                        .is_empty()
            }),
            Some(true)
        );
        writes.push(
            db.query_row("SELECT count(*), max(ordinal) FROM writes", [], |row| {
                Ok((row.get::<_, usize>(0)?, row.get::<_, usize>(1)?))
            })
            .unwrap(),
        );
        store.update_task_without_snapshot_with_transcript("task", |task| {
            crate::runtime_work::runtime_handle_messages::append_runtime_handle_user_message_presentation(
                &mut task.runtime_handle,
                json!({"clientUserMessageId":"next", "content":"Next prompt"}),
            );
        }).unwrap();
        let appended: (usize, usize) = db
            .query_row("SELECT count(*), max(ordinal) FROM writes", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(appended, (2, size));
        let reopened = RuntimeWorkStore::open_device(legacy, &database, false);
        let restored = reopened.get_task("task").unwrap();
        let rows = restored.runtime_handle["userMessagePresentations"]
            .as_array()
            .unwrap();
        assert_eq!(rows.len(), size + 1);
        assert_eq!(rows[size]["clientUserMessageId"], "next");
        assert_eq!(rows[last]["turnId"], "turn");
        assert_eq!(rows[last]["sessionThreadId"], "thread");
        assert!(rows[0].get("turnId").is_none());
    }
    assert_eq!(writes, [(1, 1), (1, 63), (1, 8191)]);
}

#[test]
fn prompt_binding_reselects_the_first_matching_row_after_a_concurrent_write() {
    use crate::runtime_work::runtime_handle_messages::bind_runtime_handle_user_message_presentation_to_turn;
    use serde_json::json;

    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("index.json");
    let database = home.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    let mut task = RuntimeTaskLink::new_pending("task".into(), "".into(), "Task".into());
    task.runtime_handle["userMessagePresentations"] = json!([
        {"clientUserMessageId":"other"}, {"clientUserMessageId":"prompt"}
    ]);
    store.try_upsert_task(task).unwrap();
    let peer = RuntimeWorkStore::open_device(legacy.clone(), &database, false);
    let mut insert = true;
    let bound =
        store
            .update_native_prompt(
                "task",
                Some("prompt"),
                |task| {
                    if std::mem::take(&mut insert) {
                        peer.try_update_task_with_transcript("task", |current| {
                current.runtime_handle["userMessagePresentations"].as_array_mut().unwrap()
                    .insert(0, json!({"client_user_message_id":"prompt", "content":"Original"}));
            }).unwrap();
                    }
                    bind_runtime_handle_user_message_presentation_to_turn(
                        &mut task.runtime_handle,
                        "prompt",
                        "turn",
                        Some("thread"),
                    );
                },
                |task| task.runtime_handle["userMessagePresentations"][0].clone(),
            )
            .unwrap();
    assert_eq!(bound["content"], "Original");
    assert_eq!(bound["turnId"], "turn");
    let reopened = RuntimeWorkStore::open_device(legacy, &database, false);
    let restored = reopened.get_task("task").unwrap();
    let rows = &restored.runtime_handle["userMessagePresentations"];
    assert_eq!(rows[0], bound);
    assert!(rows[1].get("turnId").is_none() && rows[2].get("turnId").is_none());
}

#[test]
fn attachment_index_survives_interleaved_terminal_output() {
    use serde_json::json;
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("index.json");
    let database = home.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    let peer = RuntimeWorkStore::open_device(legacy, &database, false);
    let mut task = RuntimeTaskLink::new_pending("task".into(), ".".into(), "Task".into());
    task.thread_id = Some("thread".into());
    task.running = false;
    task.updated_at = 100;
    task.completed_at = None;
    let mut messages = vec![json!({}); 300];
    messages.push(json!({"attachments":[{"id":1,"local_path":"image.png"}]}));
    task.runtime_handle = serde_json::json!({
        "messages": messages,
        "userMessagePresentations":[{"clientUserMessageId":"prompt","attachments":[{"id":2,"local_path":"note.txt"}]}],
        "completedTranscriptThreadId":"thread",
        "completedTranscriptMessages":[{"id":"cached","blocks":[{
            "id":"command","status":"running",
            "render_payload":{"kind":"command_execution","status":"inProgress"}
        }]}]
    });
    store.try_upsert_task(task).unwrap();
    let _ = peer.get_task("task").unwrap();
    let scans =
        |target: &RuntimeWorkStore| target.index.lock().unwrap().tasks.attachment_full_scans;

    let before_incremental = (scans(&store), scans(&peer));
    for output in ["first", "second"] {
        let mut updated = false;
        store.update_completed_codex_command("task", "command", |block| {
            updated = true;
            block.insert("output".into(), json!(output));
            output.len() as isize
        });
        assert!(updated);
        store.record_completed_codex_output(
            "task",
            1,
            "thread",
            vec![json!({"id":output,"blocks":[]})],
            |_, _| {},
        );
    }
    store
        .update_task_title("task", |title, _| *title = "renamed".into())
        .unwrap();
    for timestamp in [90, 80] {
        store.repair_legacy_activity_time("task", timestamp);
        assert_eq!(
            store.read_task("task", |task| task.completed_at),
            Some(Some(90))
        );
    }
    for turn in ["turn-a", "turn-b"] {
        store
            .update_native_prompt(
                "task",
                Some("prompt"),
                |task| task.runtime_handle["userMessagePresentations"][0]["turnId"] = json!(turn),
                |_| (),
            )
            .unwrap();
    }
    // Appending a second reference to the same attachment and clearing the first keeps the path valid.
    store
        .record_shell_message(
            "task",
            "",
            None,
            Some(json!({"clientUserMessageId":"prompt-2","attachments":[{"id":2,"local_path":"note.txt"}]})),
            |_| {},
        )
        .unwrap();
    store
        .update_native_prompt(
            "task",
            Some("prompt"),
            |task| task.runtime_handle["userMessagePresentations"][0]["attachments"] = json!([]),
            |_| (),
        )
        .unwrap();
    assert_eq!(
        store.task_attachment_path("task", Some(2), None).unwrap().1,
        "note.txt"
    );
    // Peer reads the incremental SQLite delta and resolves the attachment without any full scan.
    assert_eq!(
        peer.task_attachment_path("task", Some(2), None).unwrap().1,
        "note.txt"
    );

    // Removing the remaining reference denies access without a full scan.
    store
        .update_native_prompt(
            "task",
            Some("prompt-2"),
            |task| task.runtime_handle["userMessagePresentations"][0]["attachments"] = json!([]),
            |_| (),
        )
        .unwrap();
    assert_eq!(
        store
            .task_attachment_path("task", Some(2), Some("note.txt"))
            .unwrap_err()
            .code,
        "workspace_access_denied"
    );
    assert_eq!(
        peer.task_attachment_path("task", Some(2), Some("note.txt"))
            .unwrap_err()
            .code,
        "workspace_access_denied"
    );
    store
        .append_codex_platform_input(
            "task",
            json!({"id":"echo","attachments":[{"id":3,"local_path":"echo.png"}]}),
        )
        .unwrap();
    assert_eq!(
        store.task_attachment_path("task", Some(3), None).unwrap().1,
        "echo.png"
    );
    store
        .record_shell_message(
            "task",
            "",
            None,
            Some(json!({"clientUserMessageId":"prompt-3","attachments":[{"id":4,"local_path":"persisted.png"}]})),
            |_| {},
        )
        .unwrap();
    store
        .update_task("task", |task| task.running = true)
        .unwrap();
    store
        .update_task_without_snapshot("task", |task| {
            task.turn_status = Some("inProgress".into());
        })
        .unwrap();
    store
        .try_update_task("task", |task| {
            task.goal_status = Some("active".into());
        })
        .unwrap();
    store
        .upsert_user_message_presentation(
            "task",
            json!({"clientUserMessageId":"guidance-1","attachments":[{"id":5,"local_path":"guidance.png"}]}),
            |_| {},
        )
        .unwrap();
    assert_eq!(
        store.task_attachment_path("task", Some(5), None).unwrap().1,
        "guidance.png"
    );
    assert_eq!(
        store.task_attachment_path("task", Some(1), None).unwrap().1,
        "image.png"
    );
    assert_eq!(
        peer.task_attachment_path("task", Some(5), None).unwrap().1,
        "guidance.png"
    );
    store
        .record_task_send(
            "task",
            Some(json!({"clientUserMessageId":"send-1","attachments":[{"id":6,"local_path":"send.png"}]})),
            |task| {
                task.updated_at += 1;
                !task.has_platform_history()
            },
        )
        .unwrap();
    assert_eq!(
        store.task_attachment_path("task", Some(6), None).unwrap().1,
        "send.png"
    );
    assert_eq!(
        peer.task_attachment_path("task", Some(6), None).unwrap().1,
        "send.png"
    );
    assert_eq!(
        store
            .task_attachment_path("task", Some(3), Some("echo.png"))
            .unwrap_err()
            .code,
        "workspace_access_denied",
        "record_task_send clearing messages must clear MESSAGE_SOURCE attachments"
    );
    assert_eq!(
        store
            .task_attachment_path("task", Some(1), Some("image.png"))
            .unwrap_err()
            .code,
        "workspace_access_denied"
    );
    assert_eq!(
        peer.task_attachment_path("task", Some(4), None).unwrap().1,
        "persisted.png"
    );
    assert_eq!(
        (scans(&store), scans(&peer)),
        before_incremental,
        "metadata-only updates, incremental writes, peer deltas, and reads must not trigger full history scans"
    );
}

#[test]
fn retire_closed_session_prunes_presentations_and_revokes_retired_attachments() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("runtime-work.json");
    let store = RuntimeWorkStore::new(path.clone());
    let mut task = RuntimeTaskLink::new_pending("identity".into(), "/ws".into(), "Identity".into());
    task.runtime = "codex".into();
    task.thread_id = Some("thread-active".into());
    task.runtime_handle = serde_json::json!({
        "origin": {"type": "stand_in_identity"},
        "conversationSessions": [
            {"threadId": "thread-old", "startedAt": 1, "closedAt": 10}
        ],
        "userMessagePresentations": [
            {
                "clientUserMessageId": "old-prompt",
                "sessionThreadId": "thread-old",
                "attachments": [{"id": 11, "local_path": "old.txt"}]
            },
            {
                "clientUserMessageId": "active-prompt",
                "sessionThreadId": "thread-active",
                "attachments": [{"id": 12, "local_path": "active.txt"}]
            }
        ]
    });
    store.upsert_task(task);
    assert_eq!(
        store
            .task_attachment_path("identity", Some(11), None)
            .unwrap()
            .1,
        "old.txt"
    );
    assert_eq!(
        store
            .task_attachment_path("identity", Some(12), None)
            .unwrap()
            .1,
        "active.txt"
    );

    let updated = store
        .try_update_task_segments(
            "identity",
            ClosedHistoryChange::Retire,
            |_| true,
            |link| {
                assert!(
                    crate::runtime_work::conversation_sessions::retire_closed_session(
                        link,
                        "thread-old",
                        10,
                        20,
                    )
                );
            },
        )
        .unwrap()
        .unwrap();
    let presentations = updated.runtime_handle["userMessagePresentations"]
        .as_array()
        .unwrap();
    assert_eq!(presentations.len(), 1);
    assert_eq!(presentations[0]["clientUserMessageId"], "active-prompt");
    assert_eq!(
        store
            .task_attachment_path("identity", Some(11), Some("old.txt"))
            .unwrap_err()
            .code,
        "workspace_access_denied"
    );
    assert_eq!(
        store
            .task_attachment_path("identity", Some(12), None)
            .unwrap()
            .1,
        "active.txt"
    );

    let reopened = RuntimeWorkStore::new(path);
    let persisted = reopened.get_task("identity").unwrap();
    let persisted_presentations = persisted.runtime_handle["userMessagePresentations"]
        .as_array()
        .unwrap();
    assert_eq!(persisted_presentations.len(), 1);
    assert_eq!(
        persisted_presentations[0]["clientUserMessageId"],
        "active-prompt"
    );
    assert_eq!(
        reopened
            .task_attachment_path("identity", Some(11), Some("old.txt"))
            .unwrap_err()
            .code,
        "workspace_access_denied"
    );
    assert_eq!(
        reopened
            .task_attachment_path("identity", Some(12), None)
            .unwrap()
            .1,
        "active.txt"
    );
}

#[test]
fn metadata_only_sqlite_writes_preserve_codex_has_messages_and_normalized_claude_metadata() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("runtime-work/index.json");
    let database = home.path().join("data/tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);

    let mut codex = RuntimeTaskLink::new_pending("codex-task".into(), "/ws".into(), "Codex".into());
    codex.runtime = "codex".into();
    store.upsert_task(codex);
    store
        .append_codex_platform_input(
            "codex-task",
            serde_json::json!({"id": "echo-1", "role": "user", "content": "transient echo"}),
        )
        .unwrap();
    store
        .update_task("codex-task", |task| task.title = "Codex Updated".into())
        .unwrap();
    store
        .try_update_task("codex-task", |task| {
            task.goal_status = Some("active".into())
        })
        .unwrap();

    let mut claude =
        RuntimeTaskLink::new_pending("claude-task".into(), "/ws".into(), "Claude".into());
    claude.runtime = "claude_code".into();
    claude.runtime_handle = serde_json::json!({
        "messages": [{"id": "m-1", "role": "assistant", "content": "saved reply", "status": "done"}],
        "userMessagePresentations": [{"clientUserMessageId": "p-1", "content": "saved prompt"}]
    });
    store.upsert_task(claude);
    store
        .update_task_thread("claude-task", |task| {
            task.thread_id = Some("claude-session-1".into());
        })
        .unwrap();
    store
        .try_update_task_segments(
            "claude-task",
            ClosedHistoryChange::Bind,
            |_| true,
            |task| {
                task.title = "Claude Bound".into();
            },
        )
        .unwrap();

    let conn = rusqlite::Connection::open(&database).unwrap();
    let (codex_has_messages, codex_meta): (bool, Vec<u8>) = conn
        .query_row(
            "SELECT has_messages, metadata FROM runtime_work_tasks WHERE task_id = 'codex-task'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(
        !codex_has_messages,
        "codex task must not persist has_messages=1"
    );
    let codex_meta_json: Value = serde_json::from_slice(&codex_meta).unwrap();
    assert!(codex_meta_json["runtimeHandle"].get("messages").is_none());

    let (claude_has_messages, claude_meta): (bool, Vec<u8>) = conn
        .query_row(
            "SELECT has_messages, metadata FROM runtime_work_tasks WHERE task_id = 'claude-task'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(
        claude_has_messages,
        "claude task must retain has_messages=1"
    );
    let claude_meta_json: Value = serde_json::from_slice(&claude_meta).unwrap();
    assert!(
        claude_meta_json["runtimeHandle"].get("messages").is_none(),
        "metadata blob must not contain normalized messages"
    );
    assert!(
        claude_meta_json["runtimeHandle"]
            .get("userMessagePresentations")
            .is_none(),
        "metadata blob must not contain normalized presentations"
    );

    let reopened = RuntimeWorkStore::open_device(legacy, &database, true);
    let reopened_codex = reopened.get_task("codex-task").unwrap();
    assert!(
        reopened_codex.runtime_handle.get("messages").is_none(),
        "reopened codex task must not inject empty messages array"
    );
    let reopened_claude = reopened.get_task("claude-task").unwrap();
    assert_eq!(reopened_claude.title, "Claude Bound");
    assert_eq!(
        reopened_claude.runtime_handle["messages"][0]["content"],
        "saved reply"
    );
    assert_eq!(
        reopened_claude.runtime_handle["userMessagePresentations"][0]["content"],
        "saved prompt"
    );
}

#[test]
fn record_task_send_on_scoped_codex_task_preserves_enrolled_sqlite_messages() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("runtime-work/index.json");
    let database = home.path().join("data/tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    let peer = RuntimeWorkStore::open_device(legacy, &database, true);

    let mut codex =
        RuntimeTaskLink::new_pending("scoped-codex".into(), "/ws".into(), "Scoped Codex".into());
    codex.runtime = "codex".into();
    codex.runtime_handle["messages"] = serde_json::json!([{
        "id": "init-user",
        "turnId": "initial-turn",
        "role": "user",
        "content": "Initial scoped prompt",
        "createdAt": 1
    }]);
    store
        .try_create_scoped_task(codex, "account:1", "initial-turn")
        .unwrap();

    let conn = rusqlite::Connection::open(&database).unwrap();
    let enrolled_before: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM runtime_work_messages WHERE task_id = 'scoped-codex'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        enrolled_before, 1,
        "scoped codex creation must enroll initial message row in SQLite"
    );

    store
        .append_codex_platform_input(
            "scoped-codex",
            serde_json::json!({
                "id": "echo-1",
                "role": "user",
                "content": "transient echo",
                "attachments": [{"id": 21, "local_path": "echo.txt"}]
            }),
        )
        .unwrap();
    assert_eq!(
        store
            .task_attachment_path("scoped-codex", Some(21), None)
            .unwrap()
            .1,
        "echo.txt"
    );

    let scans_before = store.index.lock().unwrap().tasks.attachment_full_scans;
    store
        .record_task_send(
            "scoped-codex",
            Some(serde_json::json!({
                "clientUserMessageId": "send-1",
                "attachments": [{"id": 22, "local_path": "send.txt"}]
            })),
            |task| {
                task.updated_at += 1;
                !task.has_platform_history()
            },
        )
        .unwrap();

    let enrolled_after: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM runtime_work_messages WHERE task_id = 'scoped-codex'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        enrolled_after, 1,
        "record_task_send on Codex must not delete enrolled SQLite runtime_work_messages rows"
    );
    let current = store.get_task("scoped-codex").unwrap();
    assert!(
        current.runtime_handle.get("messages").is_none(),
        "in-memory transient Codex messages must still be cleared"
    );
    assert_eq!(
        store
            .task_attachment_path("scoped-codex", Some(21), Some("echo.txt"))
            .unwrap_err()
            .code,
        "workspace_access_denied"
    );
    assert_eq!(
        store
            .task_attachment_path("scoped-codex", Some(22), None)
            .unwrap()
            .1,
        "send.txt"
    );
    assert_eq!(
        peer.task_attachment_path("scoped-codex", Some(22), None)
            .unwrap()
            .1,
        "send.txt"
    );
    assert_eq!(
        store.index.lock().unwrap().tasks.attachment_full_scans,
        scans_before,
        "record_task_send must not trigger full attachment scans"
    );
}

#[test]
fn shell_append_and_settlement_sync_peer_attachments_without_full_scans() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("runtime-work/index.json");
    let database = home.path().join("data/tasks.sqlite");
    let store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    let peer = RuntimeWorkStore::open_device(legacy, &database, true);

    let mut claude =
        RuntimeTaskLink::new_pending("claude-shell".into(), "/ws".into(), "Claude".into());
    claude.runtime = "claude_code".into();
    claude.runtime_handle["messages"] = serde_json::json!([{
        "id": "m-0",
        "turnId": "turn-0",
        "role": "user",
        "content": "Initial",
        "attachments": [{"id": 30, "local_path": "init.txt"}]
    }]);
    store.upsert_task(claude);
    assert_eq!(
        peer.task_attachment_path("claude-shell", Some(30), None)
            .unwrap()
            .1,
        "init.txt"
    );

    let scans_before = (
        store.index.lock().unwrap().tasks.attachment_full_scans,
        peer.index.lock().unwrap().tasks.attachment_full_scans,
    );
    store
        .append_runtime_message(
            "claude-shell",
            serde_json::json!({
                "id": "m-1",
                "turnId": "turn-1",
                "role": "user",
                "content": "Follow-up",
                "attachments": [{"id": 31, "local_path": "followup.txt"}]
            }),
        )
        .unwrap();
    assert_eq!(
        store
            .task_attachment_path("claude-shell", Some(31), None)
            .unwrap()
            .1,
        "followup.txt"
    );
    assert_eq!(
        peer.task_attachment_path("claude-shell", Some(31), None)
            .unwrap()
            .1,
        "followup.txt"
    );

    store
        .record_shell_settlement(
            "claude-shell",
            "turn-1",
            serde_json::json!({
                "id": "m-2",
                "turnId": "turn-1",
                "role": "assistant",
                "content": "Done",
                "status": "done",
                "attachments": [{"id": 32, "local_path": "reply.txt"}]
            }),
            |task| {
                task.status = "done".into();
                task.interaction_status = Some("waitingForUserInput".into());
                task.updated_at += 1;
                false
            },
        )
        .unwrap();
    assert_eq!(
        store
            .task_attachment_path("claude-shell", Some(32), None)
            .unwrap()
            .1,
        "reply.txt"
    );
    assert_eq!(
        peer.task_attachment_path("claude-shell", Some(32), None)
            .unwrap()
            .1,
        "reply.txt"
    );
    assert_eq!(
        (
            store.index.lock().unwrap().tasks.attachment_full_scans,
            peer.index.lock().unwrap().tasks.attachment_full_scans,
        ),
        scans_before,
        "append_runtime_message and record_shell_settlement must sync peers incrementally with 0 full scans"
    );

    // Repeating settlement with the same message.id (even when clear_messages=true) must settle
    // terminal metadata without duplicating or wiping persisted/in-memory messages and attachments.
    store
        .record_shell_settlement(
            "claude-shell",
            "turn-1",
            serde_json::json!({
                "id": "m-2",
                "turnId": "turn-1",
                "role": "assistant",
                "content": "Done duplicate",
                "status": "done"
            }),
            |task| {
                task.status = "done".into();
                task.interaction_status = None;
                task.title = "Settled".into();
                task.completed_at = Some(999);
                task.updated_at += 1;
                true
            },
        )
        .unwrap();
    let settled = store.get_task("claude-shell").unwrap();
    assert_eq!(settled.interaction_status, None);
    assert_eq!(settled.title, "Settled");
    assert_eq!(settled.completed_at, Some(999));
    assert_eq!(
        settled.runtime_handle["messages"].as_array().unwrap().len(),
        3,
        "duplicate settlement message id must neither duplicate nor wipe existing rows"
    );
    assert_eq!(
        store
            .task_attachment_path("claude-shell", Some(32), None)
            .unwrap()
            .1,
        "reply.txt"
    );
    let peer_settled = peer.get_task("claude-shell").unwrap();
    assert_eq!(peer_settled.interaction_status, None);
    assert_eq!(peer_settled.title, "Settled");
    assert_eq!(
        peer_settled.runtime_handle["messages"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        peer.task_attachment_path("claude-shell", Some(32), None)
            .unwrap()
            .1,
        "reply.txt"
    );

    assert_eq!(
        (
            store.index.lock().unwrap().tasks.attachment_full_scans,
            peer.index.lock().unwrap().tasks.attachment_full_scans,
        ),
        scans_before
    );

    // Non-object runtime_handle (e.g. Value::Null) must auto-initialize instead of returning None.
    let mut null_handle_task = RuntimeTaskLink {
        local_task_id: "null-handle".into(),
        runtime: "codex".into(),
        goal_status: Some("active".into()),
        runtime_handle: Value::Null,
        ..Default::default()
    };
    null_handle_task.title = "Keep Me".into();
    store.upsert_task(null_handle_task);
    let scans_after_null_upsert = store.index.lock().unwrap().tasks.attachment_full_scans;
    store
        .record_task_send(
            "null-handle",
            Some(serde_json::json!({
                "clientUserMessageId": "send-null",
                "attachments": [{"id": 33, "local_path": "null.txt"}]
            })),
            |task| {
                task.updated_at += 1;
                true
            },
        )
        .unwrap();
    let updated_null = store.get_task("null-handle").unwrap();
    assert_eq!(updated_null.title, "Keep Me");
    assert_eq!(updated_null.goal_status.as_deref(), Some("active"));
    assert_eq!(
        store
            .task_attachment_path("null-handle", Some(33), None)
            .unwrap()
            .1,
        "null.txt"
    );
    assert_eq!(
        store.index.lock().unwrap().tasks.attachment_full_scans,
        scans_after_null_upsert
    );
}

#[test]
fn incremental_settlement_rebases_after_a_peer_write_and_publishes_once() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("runtime-work/index.json");
    let database = home.path().join("data/tasks.sqlite");
    let owner = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    for id in ["role", "other"] {
        owner
            .try_upsert_task(RuntimeTaskLink::new_pending(
                id.into(),
                "".into(),
                id.into(),
            ))
            .unwrap();
    }
    let completed = serde_json::json!([{
        "id":"cached-message",
        "blocks":[{
            "id":"command","status":"running",
            "render_payload":{"kind":"command_execution","status":"inProgress"}
        }]
    }]);
    owner
        .update_task("role", |task| {
            task.thread_id = Some("native-thread".into());
            task.runtime_handle["completedTranscriptThreadId"] = serde_json::json!("native-thread");
            task.runtime_handle["completedTranscriptMessages"] = completed.clone();
        })
        .unwrap();
    assert_eq!(owner.background_terminal_count(), 1);
    let peer = RuntimeWorkStore::open_device(legacy, &database, false);
    let mut staged = 0;
    let mut committed = 0;
    owner
        .settle_task(
            "role",
            |task| {
                staged += 1;
                if staged == 1 {
                    peer.update_task_metadata("other", |other| {
                        other.title = "Updated by peer".into();
                    })
                    .unwrap();
                }
                task.title = "Completed".into();
                (false, Some("new-receipt".into()))
            },
            || committed += 1,
        )
        .unwrap();
    assert_eq!(staged, 2);
    assert_eq!(committed, 1);
    assert_eq!(owner.get_task("other").unwrap().title, "Updated by peer");
    let role = peer.get_task("role").unwrap();
    assert_eq!(role.title, "Completed");
    assert!(peer.has_stand_in_role_receipt(&role, "new-receipt"));
    assert_eq!(owner.background_terminal_count(), 1);
    assert_eq!(
        owner.get_task("role").unwrap().runtime_handle["completedTranscriptMessages"],
        completed,
    );
}

#[test]
fn claude_turn_revision_commits_both_messages_binding_and_relation_without_rewriting_receipts() {
    use serde_json::json;

    let home = tempfile::tempdir().unwrap();
    let index = home.path().join("index.json");
    let database = home.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(index.clone(), &database, true);
    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        ".".into(),
        "Task".into(),
        "claude_code",
    );
    let binding = |session, turn| {
        json!({
            "agent":"ClaudeCode", "runtimeTaskId":"task", "sessionId":session,
            "lastUserInput":{"turnId":turn},
        })
    };
    task.runtime_handle["executorSession"] = binding("source-native", "source");
    store.upsert_task(task);
    let lagging = RuntimeWorkStore::open_device(index.clone(), &database, false);
    assert!(lagging.get_task("task").unwrap().runtime_handle["messages"].is_null());

    let db = rusqlite::Connection::open(&database).unwrap();
    db.pragma_update(None, "foreign_keys", true).unwrap();
    db.execute_batch(
        "INSERT INTO runtime_work_sync_enrollments VALUES ('task', 'account');
         INSERT INTO runtime_work_sync_initial_turns VALUES ('task', 'source');
         INSERT INTO runtime_work_sync_turn_provenance VALUES ('task');
         INSERT INTO runtime_work_portable_lineage VALUES ('task', 'source-native', 0);",
    )
    .unwrap();
    let message = |id, role, turn, content| {
        json!({
            "id":id, "role":role, "turnId":turn, "content":content,
        })
    };
    let mut old_user = message("user-original", "user", "source", "original question");
    old_user["clientUserMessageId"] = json!("user-original");
    let old_reply = message("reply-original", "assistant", "source", "original reply");
    assert!(store
        .record_shell_message("task", "source", Some(old_user.clone()), Some(json!({
            "clientUserMessageId":"user-original", "content":"original question", "ensureVisible":true
        })), |_| {})
        .is_some());
    assert!(store
        .record_shell_outcome(
            "task",
            "source",
            old_reply.clone(),
            100,
            Some(PortableTurnStatus::Completed),
        )
        .is_some());
    let peer = RuntimeWorkStore::open_device(index.clone(), &database, false);
    let before = serde_json::to_value(peer.portable_feed_page("account", None).unwrap()).unwrap();
    assert_eq!(before["items"].as_array().unwrap().len(), 1);
    let receipt_id = before["items"][0]["receiptId"].as_str().unwrap();
    let cursor = serde_json::from_value(before["nextCursor"].clone()).unwrap();
    let generation = || {
        db.query_row("SELECT generation FROM runtime_work_import", [], |row| {
            row.get::<_, u64>(0)
        })
        .unwrap()
    };
    let base = generation();
    let mut cached = RuntimeWorkIndex::default();
    cached.replace_task(peer.get_task("task").unwrap());

    let new_user = message("user-revision", "user", "replacement", "edited question");
    let new_reply = message(
        "reply-revision",
        "assistant",
        "replacement",
        "replacement reply",
    );
    let commit = |original_session| {
        store.record_shell_turn_revision(
            "task",
            ShellTurnRevision {
                source_turn_id: "source",
                source_session_id: original_session,
                replacement_turn_id: "replacement",
                replacement_session: binding("replacement-native", "replacement"),
                user: new_user.clone(),
                reply: new_reply.clone(),
                presentation: Some(
                    json!({"clientUserMessageId":"user-revision","turnId":"replacement"}),
                ),
                timestamp: 102,
            },
        )
    };
    assert_eq!(commit("foreign-native").unwrap(), None);
    assert_eq!(generation(), base);
    for table in ["runtime_work_turn_revisions", "runtime_work_turn_changes"] {
        db.execute_batch(&format!(
            "CREATE TRIGGER reject_revision BEFORE INSERT ON {table}
             BEGIN SELECT RAISE(ABORT, 'fixture denied revision'); END;"
        ))
        .unwrap();
        assert!(commit("source-native").is_err());
        assert_eq!(generation(), base);
        assert_eq!(
            peer.get_task("task").unwrap().runtime_handle["messages"],
            json!([old_user, old_reply])
        );
        assert_eq!(peer.shell_turn_replacement("task", "source").unwrap(), None);
        assert_eq!(
            db.query_row(
                "SELECT tainted FROM runtime_work_portable_lineage",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        db.execute_batch("DROP TRIGGER reject_revision").unwrap();
    }

    assert_eq!(commit("source-native").unwrap(), Some(()));
    assert_eq!(generation(), base + 1);
    assert_eq!(commit("source-native").unwrap(), None);
    assert_eq!(generation(), base + 1);
    let delta_db = sqlite::TaskDatabase::open_migrated(&database)
        .unwrap()
        .unwrap();
    let delta = delta_db.read_changes(base, &cached).unwrap().unwrap();
    assert_eq!(delta.generation, base + 1);
    assert_eq!(delta.tasks.len(), 1);
    let sqlite::TaskRowChange::Delta { appended, .. } = &delta.tasks[0].1 else {
        panic!("A revision must not trigger a full transcript reload");
    };
    assert_eq!(appended, &[new_user.clone(), new_reply.clone()]);
    let reopened = RuntimeWorkStore::open_device(index, &database, false);
    for reader in [&store, &peer, &lagging, &reopened] {
        let handle = reader.get_task("task").unwrap().runtime_handle;
        assert_eq!(
            handle["executorSession"],
            binding("replacement-native", "replacement")
        );
        assert_eq!(handle["lastTurnId"], "replacement");
        assert_eq!(
            handle["messages"],
            json!([old_user, old_reply, new_user, new_reply])
        );
        assert_eq!(
            handle["userMessagePresentations"][0]["ensureVisible"],
            false
        );
        assert_eq!(
            handle["userMessagePresentations"][1]["turnId"],
            "replacement"
        );
        assert_eq!(
            reader
                .shell_turn_replacement("task", "source")
                .unwrap()
                .as_deref(),
            Some("replacement")
        );
        let continued =
            serde_json::to_value(reader.portable_feed_page("account", Some(&cursor)).unwrap())
                .unwrap();
        assert_eq!(continued["resetRequired"], false);
        assert_eq!(continued["items"], json!([]));
        assert_eq!(continued["nextCursor"], before["nextCursor"]);
        let receipt = serde_json::to_value(
            reader
                .read_portable_feed_turn("account", receipt_id)
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(receipt["userText"], "original question");
        assert_eq!(receipt["assistantText"], "original reply");
    }
    assert_eq!(
        db.query_row(
            "SELECT tainted FROM runtime_work_portable_lineage",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    assert!(db
        .execute(
            "DELETE FROM runtime_work_messages WHERE task_id = 'task'",
            []
        )
        .is_err());
    assert!(store.delete_task("task").is_some());
    assert_eq!(peer.shell_turn_replacement("task", "source").unwrap(), None);
}

#[test]
fn claude_turn_revision_rejects_a_source_with_newer_transcript_rows() {
    use serde_json::json;

    let home = tempfile::tempdir().unwrap();
    let index = home.path().join("index.json");
    let database = home.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(index, &database, true);
    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        ".".into(),
        "Task".into(),
        "claude_code",
    );
    task.runtime_handle["executorSession"] = json!({
        "agent":"ClaudeCode","runtimeTaskId":"task","sessionId":"source-native",
        "lastUserInput":{"turnId":"source"},
    });
    store.upsert_task(task);
    assert!(store
        .record_shell_outcome(
            "task",
            "source",
            json!({"id":"reply-old","role":"assistant","turnId":"source"}),
            100,
            Some(PortableTurnStatus::Completed),
        )
        .is_some());
    assert!(store
        .record_shell_message(
            "task",
            "later",
            Some(json!({"id":"later-user","role":"user","turnId":"later"})),
            None,
            |_| {},
        )
        .is_some());

    let edit = store.record_shell_turn_revision(
        "task",
        ShellTurnRevision {
            source_turn_id: "source",
            source_session_id: "source-native",
            replacement_turn_id: "replacement",
            replacement_session: json!({
                "agent":"ClaudeCode","runtimeTaskId":"task","sessionId":"replacement-native",
                "lastUserInput":{"turnId":"replacement"},
            }),
            user: json!({"id":"user-revision","role":"user","turnId":"replacement"}),
            reply: json!({"id":"reply-revision","role":"assistant","turnId":"replacement"}),
            presentation: None,
            timestamp: 101,
        },
    );
    assert_eq!(edit.unwrap(), None);
    assert_eq!(
        store.shell_turn_replacement("task", "source").unwrap(),
        None
    );
    let task = store.get_task("task").unwrap();
    assert_eq!(
        task.runtime_handle["executorSession"]["sessionId"],
        "source-native"
    );
    assert_eq!(task.runtime_handle["messages"].as_array().unwrap().len(), 2);
}

#[test]
fn stopped_storage_migration_rejects_idle_wal_connection_until_writer_closes() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("runtime-work/index.json");
    let database = home.path().join("data/tasks.sqlite");
    fs::create_dir_all(database.parent().unwrap()).unwrap();
    let old = RuntimeWorkStore::new(legacy.clone());
    old.upsert_task(RuntimeTaskLink::new_pending(
        "legacy-task".into(),
        "/tmp/workspace".into(),
        "Legacy task".into(),
    ));
    drop(old);

    // Simulate a running schema-2 executor holding an idle WAL connection to data/tasks.sqlite.
    let holder = crate::task_runtime::LocalTaskStore::open(&database).unwrap();
    let error = runtime_work_storage_command("migrate", home.path(), None).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    assert!(error.to_string().contains("active writer"));
    assert!(sqlite::TaskDatabase::open_migrated(&database)
        .unwrap()
        .is_none());

    drop(holder);
    runtime_work_storage_command("migrate", home.path(), None).unwrap();
    let migrated = RuntimeWorkStore::open_device(legacy, &database, false);
    assert!(!migrated.uses_legacy_storage());
    assert_eq!(
        migrated.get_task("legacy-task").unwrap().title,
        "Legacy task"
    );
}

#[test]
fn stopped_storage_migration_rejects_live_codex_execution_lock() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("runtime-work/index.json");
    let database = home.path().join("data/tasks.sqlite");
    let old = RuntimeWorkStore::new(legacy.clone());
    old.upsert_task(RuntimeTaskLink::new_pending(
        "legacy-task".into(),
        "/tmp/workspace".into(),
        "Legacy task".into(),
    ));
    drop(old);

    let lock_path = home.path().join("codex/.execution.lock");
    fs::create_dir_all(lock_path.parent().unwrap()).unwrap();
    let lock_file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)
        .unwrap();
    fs2::FileExt::lock_exclusive(&lock_file).unwrap();

    let error = runtime_work_storage_command("migrate", home.path(), None).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    assert!(!database.exists());

    drop(lock_file);
    runtime_work_storage_command("migrate", home.path(), None).unwrap();
    assert!(sqlite::TaskDatabase::open_migrated(&database)
        .unwrap()
        .is_some());
}

#[test]
fn stopped_storage_migration_rejects_live_legacy_runtime_work_store() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("runtime-work/index.json");
    let database = home.path().join("data/tasks.sqlite");
    let seed = RuntimeWorkStore::new(legacy.clone());
    seed.upsert_task(RuntimeTaskLink::new_pending(
        "legacy-task".into(),
        "/tmp/workspace".into(),
        "Legacy task".into(),
    ));
    drop(seed);

    let live_legacy = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    assert!(live_legacy.uses_legacy_storage());

    let error = runtime_work_storage_command("migrate", home.path(), None).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    assert!(!database.exists());

    live_legacy.upsert_task(RuntimeTaskLink::new_pending(
        "concurrent-task".into(),
        "/tmp/workspace".into(),
        "Concurrent task".into(),
    ));
    drop(live_legacy);

    runtime_work_storage_command("migrate", home.path(), None).unwrap();
    let migrated = RuntimeWorkStore::open_device(legacy, &database, true);
    assert!(!migrated.uses_legacy_storage());
    assert_eq!(
        migrated.get_task("legacy-task").unwrap().title,
        "Legacy task"
    );
    assert_eq!(
        migrated.get_task("concurrent-task").unwrap().title,
        "Concurrent task"
    );
}

#[test]
fn open_device_waits_for_active_migration_and_opens_sqlite_instead_of_legacy_json() {
    let home = tempfile::tempdir().unwrap();
    let legacy = home.path().join("runtime-work/index.json");
    let database = home.path().join("data/tasks.sqlite");
    let seed = RuntimeWorkStore::new(legacy.clone());
    seed.upsert_task(RuntimeTaskLink::new_pending(
        "legacy-task".into(),
        "/tmp/workspace".into(),
        "Legacy task".into(),
    ));
    drop(seed);

    // Hold the exclusive legacy-storage lock to simulate an in-flight migration committing SQLite.
    let migration_lock = acquire_legacy_storage_exclusive_lock(&legacy).unwrap();
    let legacy_for_thread = legacy.clone();
    let database_for_thread = database.clone();
    let opener = std::thread::spawn(move || {
        RuntimeWorkStore::open_device(legacy_for_thread, &database_for_thread, true)
    });

    std::thread::sleep(Duration::from_millis(75));
    fs::create_dir_all(database.parent().unwrap()).unwrap();
    sqlite::TaskDatabase::migrate_stopped(&database, &legacy).unwrap();
    drop(migration_lock);

    let opened = opener.join().unwrap();
    assert!(!opened.uses_legacy_storage());
    assert!(!opened.persistence_unavailable);
    assert_eq!(opened.get_task("legacy-task").unwrap().title, "Legacy task");
}

#[test]
fn completed_transcript_cache_enforces_budgets_pins_running_commands_and_evicts_idle_tasks() {
    use serde_json::json;
    use transcript_cache::{
        IDLE_CACHE_TTL, MAX_COMPLETED_CACHE_BYTES_PER_TASK, MAX_COMPLETED_CACHE_MESSAGES_PER_TASK,
        MAX_COMPLETED_CACHE_TASKS, MAX_COMPLETED_CACHE_TOTAL_BYTES,
    };

    let dir = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(dir.path().join("index.json"));

    // 1. Per-task message cap preserves provider history evidence and assistant tail.
    let mut task = RuntimeTaskLink::new_pending("long-task".into(), "/proj".into(), "Long".into());
    task.thread_id = Some("thread-long".into());
    store.upsert_task(task);
    for i in 0..(MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 10) {
        store.record_completed_codex_output(
            "long-task",
            i as i64,
            "thread-long",
            vec![json!({
                "id": format!("msg-{i}"),
                "role": "assistant",
                "content": format!("answer {i}"),
                "blocks": [],
                "runtimeItems": []
            })],
            |_, _| {},
        );
    }
    let after_cap = store.get_task("long-task").unwrap();
    let live_after_cap =
        crate::runtime_work::runtime_handle_messages::completed_transcript_messages(&after_cap);
    assert_eq!(live_after_cap.len(), MAX_COMPLETED_CACHE_MESSAGES_PER_TASK);
    assert_eq!(live_after_cap[0]["id"], "msg-10");
    assert_eq!(
        after_cap.runtime_handle["providerHistoryThreadId"],
        "thread-long"
    );
    assert_eq!(
        after_cap.runtime_handle["completedTranscriptAssistantTail"],
        "answer 9"
    );

    // 2. Oversized pinned message with a running command is compacted without losing live command or neighbor IDs.
    let mut pinned =
        RuntimeTaskLink::new_pending("pinned-task".into(), "/proj".into(), "Pinned".into());
    pinned.thread_id = Some("thread-pinned".into());
    store.upsert_task(pinned);
    let huge_output = "x".repeat(MAX_COMPLETED_CACHE_BYTES_PER_TASK + 64 * 1024);
    let finished_block = json!({
        "id": "done-cmd",
        "type": "tool",
        "tool_name": "bash",
        "tool_output": huge_output,
        "status": "done",
        "render_payload": {"kind": "command_execution", "status": "completed"}
    });
    let running_block = json!({
        "id": "live-cmd",
        "type": "tool",
        "tool_name": "bash",
        "tool_output": "running...",
        "status": "pending",
        "render_payload": {"kind": "command_execution", "status": "inProgress"}
    });
    store.record_completed_codex_output(
        "pinned-task",
        10,
        "thread-pinned",
        vec![json!({
            "id": "pinned-msg",
            "role": "assistant",
            "content": "Final reply after starting server",
            "blocks": [finished_block.clone(), running_block.clone()],
            "runtimeItems": [
                {"id": "done-cmd", "type": "block", "block": finished_block},
                {"id": "live-cmd", "type": "block", "block": running_block}
            ]
        })],
        |_, _| {},
    );
    assert_eq!(store.background_terminal_count(), 1);
    let compacted = store.get_task("pinned-task").unwrap();
    let compacted_msg = &compacted.runtime_handle["completedTranscriptMessages"][0];
    assert_eq!(compacted_msg["blocks"].as_array().unwrap().len(), 1);
    assert_eq!(compacted_msg["blocks"][0]["id"], "live-cmd");
    assert_eq!(compacted_msg["runtimeItems"][0], json!({"id": "done-cmd"}));
    assert_eq!(compacted_msg["runtimeItems"][1]["id"], "live-cmd");
    assert_eq!(
        compacted.runtime_handle["providerHistoryThreadId"],
        "thread-pinned"
    );

    // 3. Cross-task LRU keeps total bytes and task count within budget while keeping pinned-task alive.
    let chunk = "y".repeat(200 * 1024);
    for i in 0..(MAX_COMPLETED_CACHE_TASKS + 4) {
        let id = format!("lru-{i}");
        let mut t = RuntimeTaskLink::new_pending(id.clone(), "/proj".into(), id.clone());
        t.thread_id = Some(format!("thread-{i}"));
        store.upsert_task(t);
        store.record_completed_codex_output(
            &id,
            i as i64,
            &format!("thread-{i}"),
            vec![json!({
                "id": format!("m-{i}"),
                "role": "assistant",
                "content": format!("reply {i}"),
                "blocks": [{"id": "b", "tool_output": chunk}],
                "runtimeItems": []
            })],
            |_, _| {},
        );
    }
    let stats = store.transcript_cache_stats();
    // Budget applies to evictable entries; pinned-task stays pinned on top of them.
    assert!(
        stats.completed_tasks <= MAX_COMPLETED_CACHE_TASKS + 1,
        "completed_tasks={} exceeded {}",
        stats.completed_tasks,
        MAX_COMPLETED_CACHE_TASKS + 1
    );
    assert!(
        stats.completed_bytes
            <= MAX_COMPLETED_CACHE_TOTAL_BYTES + MAX_COMPLETED_CACHE_BYTES_PER_TASK,
        "completed_bytes={} exceeded {}",
        stats.completed_bytes,
        MAX_COMPLETED_CACHE_TOTAL_BYTES + MAX_COMPLETED_CACHE_BYTES_PER_TASK
    );
    assert_eq!(store.background_terminal_count(), 1);
    assert!(store
        .get_task("pinned-task")
        .unwrap()
        .runtime_handle
        .get("completedTranscriptMessages")
        .is_some());
    let evicted = store.get_task("lru-0").unwrap();
    assert!(evicted
        .runtime_handle
        .get("completedTranscriptMessages")
        .is_none());
    assert_eq!(
        evicted.runtime_handle["providerHistoryThreadId"],
        "thread-0"
    );
    assert_eq!(
        evicted.runtime_handle["completedTranscriptAssistantTail"],
        "reply 0"
    );

    // 4. Archiving an idle task without running commands immediately clears its cache.
    let newest = format!("lru-{}", MAX_COMPLETED_CACHE_TASKS + 3);
    store
        .update_task(&newest, |t| {
            t.status = "archived".into();
        })
        .unwrap();
    assert!(store
        .get_task(&newest)
        .unwrap()
        .runtime_handle
        .get("completedTranscriptMessages")
        .is_none());

    // 5. Idle TTL evicts remaining unpinned tasks while keeping pinned-task intact.
    store.evict_transcript_caches_at(Instant::now() + IDLE_CACHE_TTL + Duration::from_secs(1));
    assert_eq!(store.transcript_cache_stats().completed_tasks, 1);
    assert_eq!(store.background_terminal_count(), 1);
}

#[test]
fn transcript_snapshot_cache_enforces_lru_byte_and_idle_budgets() {
    use serde_json::json;
    use transcript_cache::{
        measure_messages_bytes, IDLE_CACHE_TTL, MAX_SNAPSHOT_CACHE_TASKS,
        MAX_SNAPSHOT_CACHE_TOTAL_BYTES,
    };

    let dir = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(dir.path().join("index.json"));
    let payload = "z".repeat(220 * 1024);

    for i in 0..(MAX_SNAPSHOT_CACHE_TASKS + 3) {
        let id = format!("snap-{i}");
        let tid = format!("snap-thread-{i}");
        let mut t = RuntimeTaskLink::new_pending(id.clone(), "/proj".into(), id.clone());
        t.thread_id = Some(tid.clone());
        store.upsert_task(t);
        let msgs = vec![json!({
            "id": format!("s-{i}"),
            "role": "assistant",
            "content": format!("snapshot answer {i}"),
            "blocks": [{"id": "b", "tool_output": payload}]
        })];
        let bytes = measure_messages_bytes(&msgs);
        store.set_transcript_snapshot_messages(&id, &tid, msgs, None, None, bytes);
    }

    let stats = store.transcript_cache_stats();
    assert!(stats.snapshot_tasks <= MAX_SNAPSHOT_CACHE_TASKS);
    assert!(stats.snapshot_bytes <= MAX_SNAPSHOT_CACHE_TOTAL_BYTES);
    let evicted = store.get_task("snap-0").unwrap();
    assert!(evicted
        .runtime_handle
        .get("transcriptSnapshotMessages")
        .is_none());
    assert_eq!(
        evicted.runtime_handle["providerHistoryThreadId"],
        "snap-thread-0"
    );
    assert_eq!(
        evicted.runtime_handle["completedTranscriptAssistantTail"],
        "snapshot answer 0"
    );

    let last_id = format!("snap-{}", MAX_SNAPSHOT_CACHE_TASKS + 2);
    store.record_evicted_transcript_snapshot(
        &last_id,
        &format!("snap-thread-{}", MAX_SNAPSHOT_CACHE_TASKS + 2),
        Some("direct tail".into()),
    );
    let last = store.get_task(&last_id).unwrap();
    assert!(last
        .runtime_handle
        .get("transcriptSnapshotMessages")
        .is_none());
    assert_eq!(
        last.runtime_handle["completedTranscriptAssistantTail"],
        "direct tail"
    );

    store.evict_transcript_caches_at(Instant::now() + IDLE_CACHE_TTL + Duration::from_secs(1));
    assert_eq!(store.transcript_cache_stats().snapshot_tasks, 0);
}

#[test]
fn transcript_cache_protects_non_provider_tasks_preserves_merged_items_and_trims_finished_commands()
{
    use crate::runtime_work::runtime_handle_messages::merge_assistant_transcript_message;
    use serde_json::json;
    use transcript_cache::{
        measure_messages_bytes, IDLE_CACHE_TTL, MAX_COMPLETED_CACHE_MESSAGES_PER_TASK,
    };

    let dir = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(dir.path().join("index.json"));

    // 1. Non-provider-backed tasks (non-Codex, ephemeral, unbound thread) must not be trimmed or evicted.
    let mut claude = RuntimeTaskLink::new_pending_with_runtime(
        "claude-task".into(),
        "/proj".into(),
        "Claude".into(),
        "claude_code",
    );
    claude.thread_id = Some("claude-thread".into());
    store.upsert_task(claude);

    let mut ephemeral =
        RuntimeTaskLink::new_pending("ephemeral-task".into(), "/proj".into(), "Ephemeral".into());
    ephemeral.ephemeral = true;
    ephemeral.thread_id = Some("ephemeral-thread".into());
    store.upsert_task(ephemeral);

    for (task_id, thread_id) in [
        ("claude-task", "claude-thread"),
        ("ephemeral-task", "ephemeral-thread"),
    ] {
        for i in 0..(MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 4) {
            store.record_completed_codex_output(
                task_id,
                i as i64,
                thread_id,
                vec![json!({
                    "id": format!("msg-{i}"),
                    "role": "assistant",
                    "content": format!("kept {i}"),
                    "blocks": [],
                    "runtimeItems": []
                })],
                |_, _| {},
            );
        }
    }
    let snap_msgs = vec![json!({
        "id": "snap-1",
        "role": "assistant",
        "content": "claude snapshot"
    })];
    let snap_bytes = measure_messages_bytes(&snap_msgs);
    store.set_transcript_snapshot_messages(
        "claude-task",
        "claude-thread",
        snap_msgs,
        None,
        None,
        snap_bytes,
    );

    store.evict_transcript_caches_at(Instant::now() + IDLE_CACHE_TTL + Duration::from_secs(1));
    // Oversized snapshot eviction must also protect non-provider-backed tasks.
    store.record_evicted_transcript_snapshot(
        "claude-task",
        "claude-thread",
        Some("claude tail".into()),
    );
    assert_eq!(
        store.get_task("claude-task").unwrap().runtime_handle["completedTranscriptMessages"]
            .as_array()
            .unwrap()
            .len(),
        MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 4
    );
    assert_eq!(
        store.get_task("claude-task").unwrap().runtime_handle["transcriptSnapshotMessages"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store.get_task("ephemeral-task").unwrap().runtime_handle["completedTranscriptMessages"]
            .as_array()
            .unwrap()
            .len(),
        MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 4
    );

    // 2. Merging a compacted pinned message with ID-only stubs and omitted oversized
    //    content must preserve existing full native items and full original assistant text.
    let full_reply = format!("HEAD-{}TAIL", "x".repeat(4000));
    let existing = json!({
        "id": "assistant-1",
        "role": "assistant",
        "content": full_reply,
        "runtimeItems": [
            {"id": "done-cmd", "type": "block", "block": {"id": "done-cmd", "tool_output": "full output"}},
            {"id": "live-cmd", "type": "block", "block": {"id": "live-cmd", "status": "pending", "tool_output": "old"}}
        ]
    });
    let mut incoming_compacted = json!({
        "id": "assistant-1",
        "role": "assistant",
        "content": full_reply,
        "blocks": [
            {"id": "live-cmd", "status": "pending", "tool_output": "updated", "render_payload": {"kind": "command_execution", "status": "inProgress"}}
        ],
        "runtimeItems": [
            {"id": "done-cmd", "type": "block", "block": {"id": "done-cmd", "tool_output": "stale"}},
            {"id": "live-cmd", "type": "block", "block": {"id": "live-cmd", "status": "pending", "tool_output": "updated", "render_payload": {"kind": "command_execution", "status": "inProgress"}}}
        ]
    });
    let compacted_tail = transcript_cache::compact_pinned_completed_message(
        &mut incoming_compacted,
        transcript_cache::MAX_COMPLETED_CACHE_BYTES_PER_TASK,
    );
    assert!(compacted_tail
        .as_deref()
        .is_some_and(|t| t.ends_with("TAIL")));
    assert!(incoming_compacted.get("content").is_none());
    let merged = merge_assistant_transcript_message(&existing, incoming_compacted);
    assert_eq!(merged["content"], full_reply);
    assert_eq!(merged["runtimeItems"][0]["type"], "block");
    assert_eq!(
        merged["runtimeItems"][0]["block"]["tool_output"],
        "full output"
    );
    assert_eq!(merged["runtimeItems"][1]["block"]["tool_output"], "updated");

    // 3. Snapshot eviction must not overwrite a fresher completed tail for the same thread.
    let mut tail_task =
        RuntimeTaskLink::new_pending("tail-task".into(), "/proj".into(), "Tail".into());
    tail_task.thread_id = Some("tail-thread".into());
    store.upsert_task(tail_task);
    let old_snap = vec![json!({
        "id": "old-1",
        "role": "assistant",
        "content": "older snapshot reply"
    })];
    let old_snap_bytes = measure_messages_bytes(&old_snap);
    store.set_transcript_snapshot_messages(
        "tail-task",
        "tail-thread",
        old_snap,
        None,
        None,
        old_snap_bytes,
    );
    store.record_completed_codex_output(
        "tail-task",
        100,
        "tail-thread",
        vec![json!({
            "id": "new-1",
            "role": "assistant",
            "content": "fresher completed reply",
            "blocks": [],
            "runtimeItems": []
        })],
        |_, _| {},
    );
    // Evicting both caches at idle TTL: completed runs first and writes "fresher completed reply",
    // then snapshot eviction runs and must NOT overwrite it with "older snapshot reply".
    store.evict_transcript_caches_at(Instant::now() + IDLE_CACHE_TTL + Duration::from_secs(1));
    assert_eq!(
        store.get_task("tail-task").unwrap().runtime_handle["completedTranscriptAssistantTail"],
        "fresher completed reply"
    );

    // 4. Finishing a running command triggers per-task budget trimming when over message limit.
    let mut cmd_task =
        RuntimeTaskLink::new_pending("cmd-task".into(), "/proj".into(), "Cmd".into());
    cmd_task.thread_id = Some("cmd-thread".into());
    store.upsert_task(cmd_task);
    let mut running_msgs = Vec::new();
    for i in 0..(MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 3) {
        let block = json!({
            "id": format!("cmd-{i}"),
            "type": "tool",
            "tool_name": "bash",
            "tool_output": "ok",
            "status": "pending",
            "render_payload": {"kind": "command_execution", "status": "inProgress"}
        });
        running_msgs.push(json!({
            "id": format!("m-{i}"),
            "role": "assistant",
            "content": format!("cmd {i}"),
            "blocks": [block.clone()],
            "runtimeItems": [{"id": format!("cmd-{i}"), "type": "block", "block": block}]
        }));
    }
    store.record_completed_codex_output("cmd-task", 1, "cmd-thread", running_msgs, |_, _| {});
    assert_eq!(
        store.get_task("cmd-task").unwrap().runtime_handle["completedTranscriptMessages"]
            .as_array()
            .unwrap()
            .len(),
        MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 3
    );
    for i in 0..(MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 3) {
        store.update_completed_codex_command("cmd-task", &format!("cmd-{i}"), |block| {
            block.insert("status".into(), json!("done"));
            block["render_payload"]["status"] = json!("completed");
            0
        });
    }
    let cmd_after = store.get_task("cmd-task").unwrap();
    assert_eq!(
        crate::runtime_work::runtime_handle_messages::completed_transcript_messages(&cmd_after)
            .len(),
        MAX_COMPLETED_CACHE_MESSAGES_PER_TASK
    );

    // 4b. Many commands finishing sequentially reclaim leading tombstones in
    //     amortized O(log n) without O(n^2) shifting while keeping raw length bounded.
    let mut seq_cmd_task =
        RuntimeTaskLink::new_pending("seq-cmd-task".into(), "/proj".into(), "SeqCmd".into());
    seq_cmd_task.thread_id = Some("seq-cmd-thread".into());
    store.upsert_task(seq_cmd_task);
    let seq_total = MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 160;
    let seq_msgs: Vec<Value> = (0..seq_total)
        .map(|i| {
            let block = json!({
                "id": format!("seq-cmd-{i}"),
                "type": "tool",
                "tool_name": "bash",
                "tool_output": "ok",
                "status": "pending",
                "render_payload": {"kind": "command_execution", "status": "inProgress"}
            });
            json!({
                "id": format!("seq-m-{i}"),
                "role": "assistant",
                "content": format!("seq {i}"),
                "blocks": [block.clone()],
                "runtimeItems": [{"id": format!("seq-cmd-{i}"), "type": "block", "block": block}]
            })
        })
        .collect();
    store.record_completed_codex_output("seq-cmd-task", 1, "seq-cmd-thread", seq_msgs, |_, _| {});
    for i in 0..seq_total {
        store.update_completed_codex_command("seq-cmd-task", &format!("seq-cmd-{i}"), |block| {
            block.insert("status".into(), json!("done"));
            block["render_payload"]["status"] = json!("completed");
            0
        });
    }
    let seq_after = store.get_task("seq-cmd-task").unwrap();
    let seq_live =
        crate::runtime_work::runtime_handle_messages::completed_transcript_messages(&seq_after);
    assert_eq!(seq_live.len(), MAX_COMPLETED_CACHE_MESSAGES_PER_TASK);
    assert_eq!(
        seq_live[0]["id"],
        format!(
            "seq-m-{}",
            seq_total - MAX_COMPLETED_CACHE_MESSAGES_PER_TASK
        )
    );
    assert!(
        seq_after.runtime_handle["completedTranscriptMessages"]
            .as_array()
            .unwrap()
            .len()
            <= 2 * MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 64
    );

    // 5. Trimming unpinned messages around a pinned running command keeps
    //    command indices aligned without rebuilding the index.
    let mut mixed_task =
        RuntimeTaskLink::new_pending("mixed-task".into(), "/proj".into(), "Mixed".into());
    mixed_task.thread_id = Some("mixed-thread".into());
    store.upsert_task(mixed_task);
    let pinned_block = json!({
        "id": "pinned-cmd",
        "type": "tool",
        "tool_name": "bash",
        "tool_output": "start",
        "status": "pending",
        "render_payload": {"kind": "command_execution", "status": "inProgress"}
    });
    let mut mixed_msgs = vec![
        json!({"id": "u-0", "role": "assistant", "content": "old 0", "blocks": [], "runtimeItems": []}),
        json!({
            "id": "p-1",
            "role": "assistant",
            "content": "pinned",
            "blocks": [pinned_block.clone()],
            "runtimeItems": [{"id": "pinned-cmd", "type": "block", "block": pinned_block}]
        }),
    ];
    for i in 1..=(MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 2) {
        mixed_msgs.push(json!({
            "id": format!("u-{i}"),
            "role": "assistant",
            "content": format!("msg {i}"),
            "blocks": [],
            "runtimeItems": []
        }));
    }
    store.record_completed_codex_output("mixed-task", 1, "mixed-thread", mixed_msgs, |_, _| {});
    // u-0, u-1, u-2 evicted; p-1 remains the first live message.
    assert_eq!(
        crate::runtime_work::runtime_handle_messages::completed_transcript_messages(
            &store.get_task("mixed-task").unwrap()
        )[0]["id"],
        "p-1"
    );
    store.update_completed_codex_command("mixed-task", "pinned-cmd", |block| {
        block.insert("tool_output".into(), json!("start+more"));
        5
    });
    assert_eq!(
        crate::runtime_work::runtime_handle_messages::completed_transcript_messages(
            &store.get_task("mixed-task").unwrap()
        )[0]["blocks"][0]["tool_output"],
        "start+more"
    );
    // Repeated non-contiguous evictions behind the pinned command stay bounded via
    // tombstones + amortized compaction while keeping command updates aligned.
    for i in
        (MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 3)..(MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 90)
    {
        store.record_completed_codex_output(
            "mixed-task",
            i as i64,
            "mixed-thread",
            vec![json!({
                "id": format!("u-{i}"),
                "role": "assistant",
                "content": format!("msg {i}"),
                "blocks": [],
                "runtimeItems": []
            })],
            |_, _| {},
        );
    }
    let mixed_after_many = store.get_task("mixed-task").unwrap();
    let live_mixed = crate::runtime_work::runtime_handle_messages::completed_transcript_messages(
        &mixed_after_many,
    );
    assert_eq!(live_mixed.len(), MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 1);
    assert_eq!(live_mixed[0]["id"], "p-1");
    assert!(
        mixed_after_many.runtime_handle["completedTranscriptMessages"]
            .as_array()
            .unwrap()
            .len()
            <= 2 * (MAX_COMPLETED_CACHE_MESSAGES_PER_TASK + 1) + 64
    );
    store.update_completed_codex_command("mixed-task", "pinned-cmd", |block| {
        block.insert("tool_output".into(), json!("after-many-evictions"));
        0
    });
    assert_eq!(
        crate::runtime_work::runtime_handle_messages::completed_transcript_messages(
            &store.get_task("mixed-task").unwrap()
        )[0]["blocks"][0]["tool_output"],
        "after-many-evictions"
    );

    // 6. Evicting an older unpinned prefix must not overwrite a fresher tail
    //    recorded by a newer compacted pinned message on the same thread.
    let mut compacted_task = RuntimeTaskLink::new_pending(
        "compacted-tail-task".into(),
        "/proj".into(),
        "CompactedTail".into(),
    );
    compacted_task.thread_id = Some("compacted-thread".into());
    store.upsert_task(compacted_task);
    store.record_completed_codex_output(
        "compacted-tail-task",
        1,
        "compacted-thread",
        vec![json!({
            "id": "older-msg",
            "role": "assistant",
            "content": "older reply text",
            "blocks": [],
            "runtimeItems": []
        })],
        |_, _| {},
    );
    let oversized_block = json!({
        "id": "big-cmd",
        "type": "tool",
        "tool_name": "bash",
        "tool_output": "y".repeat(transcript_cache::MAX_COMPLETED_CACHE_BYTES_PER_TASK + 1024),
        "status": "pending",
        "render_payload": {"kind": "command_execution", "status": "inProgress"}
    });
    store.record_completed_codex_output(
        "compacted-tail-task",
        2,
        "compacted-thread",
        vec![json!({
            "id": "newer-pinned",
            "role": "assistant",
            "content": format!("{}NEWER-COMPACTED-TAIL", "z".repeat(4000)),
            "blocks": [oversized_block.clone()],
            "runtimeItems": [{"id": "big-cmd", "type": "block", "block": oversized_block}]
        })],
        |_, _| {},
    );
    let task_after = store.get_task("compacted-tail-task").unwrap();
    assert!(
        task_after.runtime_handle["completedTranscriptAssistantTail"]
            .as_str()
            .is_some_and(|tail| tail.ends_with("NEWER-COMPACTED-TAIL")),
        "expected newer compacted tail to survive older-message eviction, got {:?}",
        task_after.runtime_handle["completedTranscriptAssistantTail"]
    );
    // Updating the pinned command after eviction must still locate the block at its logical offset.
    store.update_completed_codex_command("compacted-tail-task", "big-cmd", |block| {
        block.insert("tool_output".into(), json!("after-prefix-evict"));
        0
    });
    assert_eq!(
        crate::runtime_work::runtime_handle_messages::completed_transcript_messages(
            &store.get_task("compacted-tail-task").unwrap()
        )[0]["blocks"][0]["tool_output"],
        "after-prefix-evict"
    );
    // Finishing the compacted pinned command and evicting the whole task via idle TTL
    // must preserve its newer compacted tail rather than falling back to older text.
    store.update_completed_codex_command("compacted-tail-task", "big-cmd", |block| {
        block.insert("status".into(), json!("done"));
        block["render_payload"]["status"] = json!("completed");
        0
    });
    store.evict_transcript_caches_at(Instant::now() + IDLE_CACHE_TTL + Duration::from_secs(1));
    assert!(store
        .get_task("compacted-tail-task")
        .unwrap()
        .runtime_handle["completedTranscriptAssistantTail"]
        .as_str()
        .is_some_and(|tail| tail.ends_with("NEWER-COMPACTED-TAIL")));

    // 7. When a newer ordinary reply is evicted while an older pinned message remains,
    //    `completedTranscriptAssistantTailIsLatest` is set until a newer live reply arrives.
    let mut newer_evicted_task = RuntimeTaskLink::new_pending(
        "newer-evicted-task".into(),
        "/proj".into(),
        "NewerEvicted".into(),
    );
    newer_evicted_task.thread_id = Some("newer-evicted-thread".into());
    store.upsert_task(newer_evicted_task);
    let pinned_early = json!({
        "id": "early-cmd",
        "type": "tool",
        "tool_name": "bash",
        "tool_output": "s".repeat(transcript_cache::MAX_COMPLETED_CACHE_BYTES_PER_TASK - 4096),
        "status": "pending",
        "render_payload": {"kind": "command_execution", "status": "inProgress"}
    });
    store.record_completed_codex_output(
        "newer-evicted-task",
        1,
        "newer-evicted-thread",
        vec![
            json!({
                "id": "p-early",
                "role": "assistant",
                "content": "older pinned reply",
                "blocks": [pinned_early.clone()],
                "runtimeItems": [{"id": "early-cmd", "type": "block", "block": pinned_early}]
            }),
            json!({
                "id": "u-newer",
                "role": "assistant",
                "content": format!("{}newer evicted reply", "n".repeat(8192)),
                "blocks": [],
                "runtimeItems": []
            }),
        ],
        |_, _| {},
    );
    let after_newer_evict = store.get_task("newer-evicted-task").unwrap();
    assert_eq!(
        after_newer_evict.runtime_handle["completedTranscriptAssistantTailIsLatest"],
        json!(true)
    );
    assert!(
        after_newer_evict.runtime_handle["completedTranscriptAssistantTail"]
            .as_str()
            .is_some_and(|tail| tail.ends_with("newer evicted reply"))
    );
    // Finishing the older pinned command and triggering either whole-task eviction
    // (`evict_task`) or emptying trim (`trim_task_to_budget`) must preserve the
    // fresher saved tail rather than overwriting it with `"older pinned reply"`.
    store.update_completed_codex_command("newer-evicted-task", "early-cmd", |block| {
        block.insert("status".into(), json!("done"));
        block["render_payload"]["status"] = json!("completed");
        0
    });
    store.evict_transcript_caches_at(Instant::now() + IDLE_CACHE_TTL + Duration::from_secs(1));
    let after_old_evicted = store.get_task("newer-evicted-task").unwrap();
    assert!(
        after_old_evicted.runtime_handle["completedTranscriptAssistantTail"]
            .as_str()
            .is_some_and(|tail| tail.ends_with("newer evicted reply")),
        "older command eviction overwrote fresher tail: {:?}",
        after_old_evicted.runtime_handle["completedTranscriptAssistantTail"]
    );

    // Also verify the emptying trim path (older command itself exceeds byte budget
    // when it finishes, so `trim_task_to_budget` empties the cache immediately).
    let mut empty_trim_task = RuntimeTaskLink::new_pending(
        "empty-trim-newer-tail".into(),
        "/proj".into(),
        "EmptyTrimNewerTail".into(),
    );
    empty_trim_task.thread_id = Some("empty-trim-thread".into());
    store.upsert_task(empty_trim_task);
    let oversized_early = json!({
        "id": "oversized-early-cmd",
        "type": "tool",
        "tool_name": "bash",
        "tool_output": "q".repeat(transcript_cache::MAX_COMPLETED_CACHE_BYTES_PER_TASK + 2048),
        "status": "pending",
        "render_payload": {"kind": "command_execution", "status": "inProgress"}
    });
    store.record_completed_codex_output(
        "empty-trim-newer-tail",
        1,
        "empty-trim-thread",
        vec![
            json!({
                "id": "p-early-huge",
                "role": "assistant",
                "content": "older huge pinned reply",
                "blocks": [oversized_early.clone()],
                "runtimeItems": [{"id": "oversized-early-cmd", "type": "block", "block": oversized_early}]
            }),
            json!({
                "id": "u-newer-2",
                "role": "assistant",
                "content": "newer reply before empty trim",
                "blocks": [],
                "runtimeItems": []
            }),
        ],
        |_, _| {},
    );
    // `u-newer-2` was evicted because `p-early-huge` already exceeded byte budget.
    // Now finish `oversized-early-cmd`, which causes `trim_task_to_budget` to empty
    // `p-early-huge` immediately; the fresher tail must still be preserved.
    store.update_completed_codex_command("empty-trim-newer-tail", "oversized-early-cmd", |block| {
        block.insert("status".into(), json!("done"));
        block["render_payload"]["status"] = json!("completed");
        0
    });
    let after_empty_trim = store.get_task("empty-trim-newer-tail").unwrap();
    assert!(after_empty_trim
        .runtime_handle
        .get("completedTranscriptMessages")
        .is_none());
    assert_eq!(
        after_empty_trim.runtime_handle["completedTranscriptAssistantTail"],
        "newer reply before empty trim"
    );

    // Appending a still-newer non-evicted reply clears the flag.
    store.record_completed_codex_output(
        "newer-evicted-task",
        2,
        "newer-evicted-thread",
        vec![json!({
            "id": "u-newest",
            "role": "assistant",
            "content": "brand new reply",
            "blocks": [],
            "runtimeItems": []
        })],
        |_, _| {},
    );
    let after_newest = store.get_task("newer-evicted-task").unwrap();
    assert!(after_newest
        .runtime_handle
        .get("completedTranscriptAssistantTailIsLatest")
        .is_none());
}
