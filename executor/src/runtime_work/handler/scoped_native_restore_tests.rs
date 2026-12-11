// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn account_native_restore_cancellation_keeps_gate_until_install_rollback() {
    use crate::runtime_work::handler::collection::TaskSendGate;
    use tokio::sync::oneshot;

    struct Rollback {
        gate: Arc<TaskSendGate>,
        observed: Option<oneshot::Sender<bool>>,
    }

    impl Drop for Rollback {
        fn drop(&mut self) {
            let held = self.gate.clone().try_lock_owned().is_err();
            self.observed.take().unwrap().send(held).unwrap();
        }
    }

    crate::test_env::run_with_executor_home(async {
        let handler = RuntimeWorkRpcHandler::new("scope-test", "/bin/false");
        let gate = handler.task_send_gate("cancelled-restore");
        let guard = gate.clone().lock_owned().await;
        let worker_gate = gate.clone();
        let (started, worker_started) = oneshot::channel();
        let (finish, finish_worker) = std::sync::mpsc::channel();
        let (rolled_back, rollback_observed) = oneshot::channel();
        let task = tokio::spawn(run_restore_install(guard, move || {
            started.send(()).unwrap();
            finish_worker.recv().unwrap();
            Ok(Rollback {
                gate: worker_gate,
                observed: Some(rolled_back),
            })
        }));
        worker_started.await.unwrap();
        task.abort();
        assert!(matches!(task.await, Err(error) if error.is_cancelled()));
        let held_after_abort = gate.clone().try_lock_owned().is_err();
        finish.send(()).unwrap();
        assert!(held_after_abort);
        assert!(rollback_observed.await.unwrap());
        tokio::time::timeout(Duration::from_secs(1), gate.lock_owned())
            .await
            .expect("restore gate must be released after rollback");
    });
}

#[test]
fn account_native_restore_rejects_rotated_receipts_before_reading_segments() {
    crate::test_env::run_with_executor_home(async {
        let handler = RuntimeWorkRpcHandler::new("scope-test", "/bin/false");
        let account = "a".repeat(64);
        let other = "b".repeat(64);
        let first = handler.set_portable_scope(Some(&account)).unwrap();
        handler.set_portable_scope(Some(&other));
        let current = handler.set_portable_scope(Some(&account)).unwrap();
        let descriptor = json!({
            "accountScope": account,
            "transcriptId": "document",
            "sequence": 5,
            "segments": [{"path": "/not-accessed"}]
        });

        for generation in ["", first.as_str()] {
            let error = handler
                .restore_account_native_transcript(descriptor.clone(), generation)
                .await
                .unwrap_err();
            assert_eq!(error.code, "sync_account_changed");
        }
        let error = handler
            .restore_account_native_transcript(descriptor, &current)
            .await
            .unwrap_err();
        assert_eq!(error.code, "bad_request");
    });
}

#[test]
fn account_native_restore_retries_exact_owned_revision_without_loading_archives() {
    crate::test_env::run_with_executor_home(async {
        let directory = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("scope-test", "/bin/false");
        handler.store = RuntimeWorkStore::open_device(
            directory.path().join("index.json"),
            &directory.path().join("tasks.sqlite"),
            true,
        );
        let account = "a".repeat(64);
        let other = "b".repeat(64);
        let transcript_id = "native";
        let task_id = scoped_native_task_id(&account, transcript_id);
        assert_ne!(task_id, scoped_native_task_id(&other, transcript_id));
        let target = scoped_native_home(&account, transcript_id, 2);
        assert_eq!(target.file_name().unwrap(), "2");
        assert_eq!(target.parent().unwrap().file_name().unwrap(), &*task_id);
        assert_ne!(target, scoped_native_home(&other, transcript_id, 2));
        assert_ne!(target, scoped_native_home(&account, transcript_id, 3));
        assert!(!task_id.contains('/'));
        let thread_id = uuid::Uuid::new_v4().to_string();
        let expected = NativeRestoreBinding {
            task_id: task_id.clone(),
            thread_id: thread_id.clone(),
            account_scope: account.clone(),
            transcript_id: transcript_id.into(),
            sequence: 2,
        };
        let mut link = RuntimeTaskLink::new_pending(
            task_id,
            directory.path().to_string_lossy().into_owned(),
            "Owned".into(),
        );
        link.thread_id = Some(thread_id);
        handler
            .store
            .commit_scoped_native_restore(link, None, &expected)
            .unwrap();
        let generation = handler.set_portable_scope(Some(&account)).unwrap();

        let restore = handler
            .restore_account_native_transcript(
                json!({
                    "accountScope": account,
                    "transcriptId":transcript_id,
                    "sequence":2,
                    "taskId":"unrelated-task"
                }),
                &generation,
            )
            .await
            .unwrap();
        assert_eq!(restore, expected);
        assert!(handler.local_task_link("unrelated-task").is_none());

        let error = handler
            .restore_account_native_transcript(
                json!({
                    "accountScope": account,
                    "transcriptId":transcript_id,
                    "sequence":1
                }),
                &generation,
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "transcript_restore_failed");
    });
}

#[cfg(unix)]
#[test]
fn account_native_restore_requires_private_owned_directories() {
    use std::os::unix::fs::PermissionsExt;

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("restore");
    let task = root.join("task");
    let home = task.join("1");
    std::fs::create_dir(&root).unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).unwrap();

    assert_eq!(
        create_scoped_native_home(&home).unwrap_err(),
        "Scoped native restore target must be private"
    );
    assert!(!task.exists());

    std::fs::remove_dir(&root).unwrap();
    create_scoped_native_home(&home).unwrap();
    create_scoped_native_home(&home).unwrap();
    for owned in [root, task, home] {
        assert_eq!(owned.metadata().unwrap().permissions().mode() & 0o077, 0);
    }
}

#[test]
#[ignore = "requires a pinned Codex binary in WEWORK_E2E_CODEX_BIN"]
fn account_native_restore_installs_real_codex_state_outside_public_home_inventory() {
    use crate::runtime_work::native_transcript::ExportRequest;
    use rusqlite::{params, Connection};

    let binary = std::env::var("WEWORK_E2E_CODEX_BIN").expect("Set a pinned Codex binary");
    crate::test_env::run_with_executor_home(async {
        let root = crate::agents::executor_home();
        let mut handler = RuntimeWorkRpcHandler::new("scope-native-fixture", &binary);
        handler.store = RuntimeWorkStore::open_device(
            root.join("index.json"),
            &root.join("tasks.sqlite"),
            true,
        );
        let source_home = root.join("fixture-source");
        let workspace = root.join("fixture-workspace");
        std::fs::create_dir(&source_home).unwrap();
        std::fs::create_dir(&workspace).unwrap();
        std::fs::write(workspace.join("readme.txt"), "owned-data").unwrap();
        let thread = uuid::Uuid::new_v4().to_string();
        let rollout = source_home.join("fixture.jsonl");
        std::fs::write(
            &rollout,
            format!(
                "{}\n",
                json!({"type":"session_meta","payload":{"id":thread,"cwd":workspace}})
            ),
        )
        .unwrap();
        handler
            .codex_app_server
            .initialize_unregistered_home(source_home.clone())
            .await
            .unwrap();
        let db = Connection::open(source_home.join("state_5.sqlite")).unwrap();
        db.execute(
            "INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider,
             cwd, title, sandbox_policy, approval_mode)
             VALUES (?1,?2,1,1,'cli','openai',?3,'restored fixture','read-only','never')",
            params![
                thread,
                rollout.to_string_lossy(),
                workspace.to_string_lossy()
            ],
        )
        .unwrap();
        drop(db);

        let key = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=".to_owned();
        let from = NativeRestoreTarget::for_named_home(source_home.clone()).unwrap();
        let snapshot = export_segment(
            ExportRequest {
                transcript_id: "cloud-record".into(),
                task_id: "source-local-task".into(),
                title: "Owned restore".into(),
                workspace_path: workspace,
                workspace_paths: None,
                workspace_snapshot: None,
                thread_id: thread.clone(),
                sequence: 1,
                base_sequence: 0,
                rollout_start: 0,
                history_pruned_through: None,
                snapshot: true,
                encryption_key: key.clone(),
            },
            &from,
        )
        .unwrap();

        let account = "a".repeat(64);
        let generation = handler.set_portable_scope(Some(&account)).unwrap();
        let result = handler
            .restore_account_native_transcript(
                json!({
                    "accountScope": account,
                    "transcriptId": "cloud-record",
                    "sequence": 1,
                    "encryptionKey": key,
                    "segments": [{
                        "path": snapshot.path,
                        "sha256": snapshot.sha256,
                        "sequence":1,
                        "format": snapshot.format,
                    }]
                }),
                &generation,
            )
            .await
            .unwrap();

        assert_eq!(result.thread_id, thread);
        let owned_home = scoped_native_home(&account, "cloud-record", 1);
        let link = handler.local_task_link(&result.task_id).unwrap();
        assert!(Path::new(&link.workspace_path).starts_with(&owned_home));
        assert_eq!(
            std::fs::read_to_string(Path::new(&link.workspace_path).join("readme.txt")).unwrap(),
            "owned-data",
        );
        assert!(handler
            .codex_app_server
            .history_clients()
            .iter()
            .all(|(home, _)| *home != owned_home && *home != source_home));
        assert!(!handler
            .store
            .device_catalog_address_is_public(&result.task_id, Some(&thread))
            .unwrap());
    });
}
