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
    record_pending_archived_fork_deletion(&reopened, operation, pending()).unwrap();
    assert!(
        read_matching_archived_fork_deletion(&path, &finished)
            .unwrap()
            .unwrap()
            .finished
    );
    retire_orphaned_archived_fork_record(&reopened, operation).unwrap();
    assert!(path.is_file());

    reopened
        .finish_archived_fork_task_deletion(&archived)
        .unwrap();
    let reopened = RuntimeWorkStore::new(index);
    assert_eq!(
        archived_fork_deletions(&archived_fork_deletion_directory(&reopened)).unwrap(),
        HashSet::from([operation])
    );
    retire_orphaned_archived_fork_record(&reopened, operation).unwrap();
    assert!(!path.exists());
    let error = record_pending_archived_fork_deletion(&store, operation, pending()).unwrap_err();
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
