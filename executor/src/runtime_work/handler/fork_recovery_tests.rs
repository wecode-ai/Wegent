// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn archived_fork_inventory_uses_only_complete_results() {
    let root = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(root.path().join("index.json"));
    let pending = uuid::Uuid::new_v4();
    let cleanup = uuid::Uuid::new_v4();
    fs::write(archived_fork_receipt_path(&store, &pending.to_string()), []).unwrap();
    fs::write(archived_fork_cleanup_path(&store, cleanup), []).unwrap();
    fs::write(root.path().join("unrelated"), []).unwrap();

    assert_eq!(
        RuntimeWorkRpcHandler::archived_fork_receipt_inventory(&store, 2).unwrap(),
        None,
        "a partial scan cannot exclude known archived forks"
    );
    assert_eq!(
        RuntimeWorkRpcHandler::archived_fork_receipt_inventory(&store, 8).unwrap(),
        Some(HashSet::from([pending, cleanup]))
    );
}

#[test]
fn archived_fork_journal_retires_after_restart_only_when_the_row_is_absent() {
    let root = tempfile::tempdir().unwrap();
    let index = root.path().join("index.json");
    let store = RuntimeWorkStore::new(index.clone());
    let operation = uuid::Uuid::new_v4();
    let archived = store
        .try_insert_fork_task(RuntimeTaskLink {
            local_task_id: "child".into(),
            thread_id: Some("child".into()),
            runtime: "codex".into(),
            status: "archived".into(),
            parent: Some(json!({
                "forkOperationId": operation,
                "threadId": "parent",
                "lastTurnId": "turn",
            })),
            ..Default::default()
        })
        .unwrap();
    let path = archived_fork_deletion_path(&store, operation);
    let mut finished = ArchivedForkDeletion::from_link(&archived, "child");
    finished.finished = true;
    write_archived_fork_deletion(&path, &finished).unwrap();
    let reopened = RuntimeWorkStore::new(index.clone());
    let pending = || ArchivedForkDeletion::from_link(&archived, "child");
    record_pending_archived_fork_deletion(&reopened, operation, &archived, pending()).unwrap();
    assert!(
        read_matching_archived_fork_deletion(&path, &finished)
            .unwrap()
            .unwrap()
            .finished
    );
    let mut changed = pending();
    changed.revision = Some("new revision".into());
    assert!(read_matching_archived_fork_deletion(&path, &changed).is_err());
    retire_orphaned_archived_fork_record(&reopened, operation).unwrap();
    assert!(path.is_file());

    reopened
        .finish_archived_fork_task_deletion(&archived, None)
        .unwrap();
    let reopened = RuntimeWorkStore::new(index);
    assert_eq!(
        archived_fork_deletions(&archived_fork_deletion_directory(&reopened)).unwrap(),
        HashSet::from([operation])
    );
    retire_orphaned_archived_fork_record(&reopened, operation).unwrap();
    assert!(!path.exists());
    let error =
        record_pending_archived_fork_deletion(&store, operation, &archived, pending()).unwrap_err();
    assert_eq!(error.code, ARCHIVED_FORK_CLEANUP_CONFLICT);
    assert!(!path.exists());
}

#[tokio::test]
async fn fork_acknowledgement_retries_failed_retirement() {
    let root = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(root.path().join("index.json"));
    let receipt = ForkReceipt::keyed(
        &store,
        &json!({"forkOperationId": "550e8400-e29b-41d4-a716-446655440000"}),
    )
    .unwrap()
    .unwrap();
    receipt
        .write(&ForkReceiptState::Committed {
            thread_id: "child".into(),
            source_thread_id: None,
            turn_id: None,
        })
        .await
        .unwrap();

    let error = receipt
        .acknowledge_with(store.clone(), "child", |path| {
            // The receipt must remain readable until unlink. Simulate a
            // removal failure independently of permissions on the CI user.
            let contents: Value = serde_json::from_slice(&fs::read(path)?).unwrap();
            assert_eq!(contents["receipt"]["thread_id"], "child");
            Err(io::ErrorKind::PermissionDenied.into())
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "storage_error");
    assert!(error.message.contains("retire fork receipt"));
    assert!(receipt.path.is_file());
    receipt.acknowledge(store.clone(), "child").await.unwrap();
    assert!(!receipt.path.exists());
    receipt.acknowledge(store, "child").await.unwrap();
}

#[test]
fn visible_finished_journal_requires_a_directory_sync_before_finalization() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("entry.json");
    let mut deletion = ArchivedForkDeletion::from_link(
        &RuntimeTaskLink {
            local_task_id: "child".into(),
            parent: Some(json!({"threadId": "parent"})),
            ..Default::default()
        },
        "child",
    );
    deletion.finished = true;
    write_archived_fork_deletion(&path, &deletion).unwrap();
    let contents = fs::read(&path).unwrap();
    let error = write_archived_fork_deletion_with(&path, &deletion, |observed| {
        assert_eq!(observed, path);
        Err(storage_error("sync journal", "unavailable"))
    })
    .unwrap_err();
    assert_eq!(error.code, ARCHIVED_FORK_DELETION_UNCERTAIN);
    assert!(error.message.contains("sync journal"));
    assert_eq!(fs::read(&path).unwrap(), contents);
    write_archived_fork_deletion(&path, &deletion).unwrap();
}

#[test]
fn cancelled_archive_journal_survives_a_tombstone_writer_failure() {
    let root = tempfile::tempdir().unwrap();
    let index = root.path().join("index.json");
    let store = RuntimeWorkStore::new(index.clone());
    let operation = uuid::Uuid::new_v4();
    let link = store
        .try_insert_fork_task(RuntimeTaskLink {
            local_task_id: "child".into(),
            thread_id: Some("child".into()),
            runtime: "codex".into(),
            status: "archived".into(),
            parent: Some(json!({
                "forkOperationId": operation,
                "threadId": "parent",
                "lastTurnId": "turn",
            })),
            ..Default::default()
        })
        .unwrap();
    let rollback = ArchivedDeleteRollback {
        generation: Some(uuid::Uuid::new_v4()),
        errors: vec!["Codex refused to delete the thread".into()],
    };
    let mut identity = ArchivedForkDeletion::from_link(&link, "child");
    identity.generation = rollback.generation;
    let journal = archived_fork_deletion_path(&store, operation);
    record_pending_archived_fork_deletion(&store, operation, &link, identity).unwrap();

    let lock = index.with_file_name("index.json.writer.lock");
    fs::remove_file(&lock).unwrap();
    fs::create_dir(&lock).unwrap();
    assert!(rollback_archived_fork_deletion(&store, operation, &link, "child", &rollback).is_err());
    assert!(store.is_deleted_archived_task_id("child"));
    let reopened = RuntimeWorkStore::new(index);
    let saved = read_matching_archived_fork_deletion(
        &journal,
        &ArchivedForkDeletion::from_link(&link, "child"),
    )
    .unwrap()
    .unwrap();
    assert!(saved.cancelled);
    assert!(!saved.finished);
    assert_eq!(saved.generation, rollback.generation);
    assert_eq!(saved.rollback_errors, rollback.errors);
    fs::remove_dir(&lock).unwrap();
    rollback_archived_fork_deletion(&reopened, operation, &link, "child", &rollback).unwrap();
    assert!(!journal.exists());
    assert!(!reopened.is_deleted_archived_task_id("child"));
    assert!(reopened
        .current_archived_fork_cleanup_target(&link, true)
        .unwrap()
        .is_some());

    // A retry whose unlink was visible but not synced may still be queued
    // while a later request publishes an intent for the same task revision.
    let mut replacement = ArchivedForkDeletion::from_link(&link, "child");
    replacement.generation = Some(uuid::Uuid::new_v4());
    record_pending_archived_fork_deletion(&reopened, operation, &link, replacement).unwrap();
    let pending = fs::read(&journal).unwrap();
    let stale =
        rollback_archived_fork_deletion(&store, operation, &link, "child", &rollback).unwrap_err();
    assert_eq!(stale.code, ARCHIVED_FORK_CLEANUP_CONFLICT);
    assert_eq!(fs::read(&journal).unwrap(), pending);
    assert!(store.is_deleted_archived_task_id("child"));
}
