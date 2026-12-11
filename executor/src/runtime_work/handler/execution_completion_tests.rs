use super::super::tests::isolated_runtime_work_handler;
use super::*;
use std::sync::{mpsc, TryLockError};

fn active_task(label: &str) -> (RuntimeWorkRpcHandler, PathBuf, u64) {
    let (handler, root) = isolated_runtime_work_handler(label);
    let mut task = RuntimeTaskLink::new_pending("task".into(), "".into(), "Task".into());
    task.thread_id = Some("thread".into());
    handler.store.upsert_task(task);
    let (cancel, _cancelled) = oneshot::channel();
    let (_stopped, stopped_rx) = oneshot::channel();
    let execution = handler.start_local_task_execution("task".into(), cancel, stopped_rx);
    handler.record_active_codex_turn("task", execution, "thread".into(), "turn".into());
    (handler, root, execution)
}

#[test]
fn completion_keeps_its_claim_until_the_terminal_state_is_written() {
    for cancelled in [false, true] {
        let (handler, root, execution) = active_task("completion-claim");
        if cancelled {
            assert!(handler.request_active_turn_stop("task"));
        }
        let reader = handler.store.clone();
        let (entered, entered_rx) = mpsc::channel();
        let (release, release_rx) = mpsc::channel();
        let locked = std::thread::spawn(move || {
            reader.read_task("task", |_| {
                entered.send(()).unwrap();
                release_rx.recv().unwrap();
            });
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let completing = handler.clone();
        let (started, started_rx) = mpsc::channel();
        let completed = std::thread::spawn(move || {
            started.send(()).unwrap();
            if cancelled {
                completing.settle_cancelled_local_task_execution("task", execution)
            } else {
                completing.finish_local_task("task", execution, None, "cancelled")
            }
        });
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        let retained = loop {
            match handler.active_local_executions.try_lock() {
                Err(TryLockError::WouldBlock) => {}
                Ok(active) if !active.contains_key("task") => break false,
                Err(TryLockError::Poisoned(_)) => break false,
                _ => {}
            }
            if Instant::now() >= deadline {
                break true;
            }
            std::thread::yield_now();
        };
        release.send(()).unwrap();
        locked.join().unwrap();
        assert!(completed.join().unwrap());
        assert!(
            retained,
            "stop must not acknowledge completion before the terminal state is written"
        );
        assert_eq!(handler.store.get_task("task").unwrap().status, "cancelled");
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn completion_releases_execution_claims_before_telemetry_writes() {
    for reconcile in [false, true] {
        let (handler, root, execution) = active_task("completion-telemetry");
        let path = root.join("tasks.sqlite");
        let facts = LocalTaskStore::open(&path).unwrap();
        facts.configure_stand_in_telemetry(7, true, None).unwrap();
        handler.store.set_telemetry_path(path.clone());
        handler.store.update_task("task", |task| {
            task.runtime_handle["origin"] = json!({"initiatedBy":"stand_in_identity","userId":7});
            task.runtime_handle["lastTurnId"] = json!("turn");
        });
        let expected = handler
            .local_execution_reconciliation_guard("task")
            .unwrap();
        let writer = rusqlite::Connection::open(path).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        let completing = handler.clone();
        let completed = std::thread::spawn(move || {
            if reconcile {
                completing.reconcile_terminal_local_execution(
                    "task",
                    "thread",
                    "cancelled",
                    "test",
                    &expected,
                    "turn",
                )
            } else {
                completing.finish_local_task("task", execution, None, "cancelled")
            }
        });
        let deadline = Instant::now() + Duration::from_secs(2);
        let published = loop {
            if handler
                .store
                .read_task("task", |task| task.status == "cancelled")
                .unwrap()
            {
                break true;
            }
            if Instant::now() >= deadline {
                break false;
            }
            std::thread::yield_now();
        };
        let released = handler
            .active_local_executions
            .try_lock()
            .is_ok_and(|active| !active.contains_key("task"));
        writer.execute_batch("ROLLBACK").unwrap();
        assert!(completed.join().unwrap());
        assert!(published);
        assert!(
            released,
            "SQLite telemetry cannot retain the execution-control mutex"
        );
        drop(writer);
        drop(facts);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn acp_completion_commits_terminal_state_and_outbox_once_without_rewriting_transcript() {
    let (mut handler, root) = isolated_runtime_work_handler("completion-sqlite");
    let index = root.join("runtime-work/index.json");
    let database = root.join("tasks.sqlite");
    handler.store = RuntimeWorkStore::open_device(index.clone(), &database, true);
    let mut link =
        RuntimeTaskLink::new_pending_with_runtime("task".into(), "".into(), "Task".into(), "acp");
    link.runtime_handle = json!({
        "messages":[{"role":"user","turnId":"turn","id":"opening-message"}],
        "lastTurnId":"turn",
        "origin":{"type":"stand_in_task","roleDelegation":{"root":"role-root"}},
        "executionRequest":{
            "runtime_command_id":"stand-in-role-result:upstream",
            "standInRoleResultRoot":"role-root"
        },
    });
    handler.store.try_upsert_task(link).unwrap();
    let (cancel, _cancelled) = oneshot::channel();
    let (_stopped, stopped_rx) = oneshot::channel();
    let execution = handler.start_local_task_execution("task".into(), cancel, stopped_rx);
    let peer = RuntimeWorkStore::open_device(index, &database, false);
    let sql = rusqlite::Connection::open(&database).unwrap();
    sql.execute_batch(
        "CREATE TRIGGER fail_settlement BEFORE UPDATE ON runtime_work_tasks
         BEGIN SELECT RAISE(ABORT, 'settlement interrupted'); END;
         CREATE TRIGGER keep_transcript BEFORE DELETE ON runtime_work_messages
         BEGIN SELECT RAISE(ABORT, 'transcript rewrite'); END;",
    )
    .unwrap();
    assert!(!handler.finish_local_task("task", execution, None, "done"));
    assert_eq!(handler.active_local_execution_id("task"), Some(execution));
    let unchanged = peer.get_task("task").unwrap();
    assert!(handler
        .store
        .read_task("task", |task| task.running)
        .unwrap());
    assert_eq!(unchanged.status, "interrupted");
    assert!(unchanged.runtime_handle.get("standInResult").is_none());
    assert!(!peer.has_stand_in_role_receipt(&unchanged, "stand-in-role-result:upstream"));

    sql.execute_batch("DROP TRIGGER fail_settlement").unwrap();
    assert!(handler.finish_local_task("task", execution, None, "done"));
    assert_eq!(handler.active_local_execution_id("task"), None);
    let completed = peer.get_task("task").unwrap();
    assert_eq!(completed.status, "done");
    assert_eq!(completed.runtime_handle["standInResult"]["status"], "done");
    assert_eq!(
        completed.runtime_handle["standInResult"]["completedAt"],
        json!(completed.completed_at)
    );
    assert!(peer.has_stand_in_role_receipt(&completed, "stand-in-role-result:upstream"));
    assert!(completed
        .runtime_handle
        .get("standInRoleConsumedResults")
        .is_none());
    assert_eq!(
        completed.runtime_handle["messages"],
        unchanged.runtime_handle["messages"]
    );

    handler.store = peer;
    handler.record_stand_in_completion_outbox("task", "done");
    let replayed = handler.store.get_task("task").unwrap();
    assert_eq!(
        replayed.runtime_handle["standInResult"],
        completed.runtime_handle["standInResult"]
    );
    assert_eq!(replayed.snapshot_revision, completed.snapshot_revision);
    assert!(handler
        .store
        .has_stand_in_role_receipt(&replayed, "stand-in-role-result:upstream"));
    assert_eq!(
        sql.query_row(
            "SELECT count(*) FROM runtime_work_role_receipts WHERE task_id = 'task'",
            [],
            |row| row.get::<_, u64>(0)
        )
        .unwrap(),
        1
    );
    drop(sql);
    drop(handler);
    fs::remove_dir_all(root).unwrap();
}
