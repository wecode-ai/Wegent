use super::*;

#[cfg(unix)]
fn process_cpu_seconds() -> f64 {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    // getrusage initializes the complete structure on success.
    assert_eq!(
        unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) },
        0
    );
    let usage = unsafe { usage.assume_init() };
    (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) as f64
        + (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) as f64 / 1_000_000.0
}

#[test]
fn cached_inventory_completes_while_startup_reconciliation_is_locked() {
    let _env = crate::test_env::lock();
    let codex_home = tempfile::tempdir().unwrap();
    let _codex_home = ScalarEnv::set("CODEX_HOME", codex_home.path().to_str().unwrap());
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let (handler, root) = isolated_runtime_work_handler("inventory-during-recovery");
            let reconciliation = handler.worktree_reconciliation_state.lock().await;
            let result = tokio::time::timeout(
                Duration::from_secs(2),
                handler.dispatch("runtime.tasks.list", json!({"preferCached": true})),
            )
            .await;
            drop(reconciliation);
            let _ = fs::remove_dir_all(root);
            result
        });

    let response = result
        .expect("Task inventory must not wait for worktree reconciliation")
        .unwrap();
    assert!(response["workspaces"].is_array());
}

#[tokio::test]
async fn cached_inventory_reads_do_not_write_issue_statuses() {
    let (handler, root) = isolated_runtime_work_handler("read-only-inventory");
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let binding = store
        .ensure_default_work_item_binding("device-1", "task-0", "Inventory", "")
        .unwrap();
    let issue_id = binding.loop_item_id.unwrap();
    let connection = rusqlite::Connection::open(handler.task_store_path.as_ref()).unwrap();
    // A synthetic history approximates a long-lived profile, without reading personal data.
    connection
        .execute_batch(
            "WITH RECURSIVE history(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 2000
         ) INSERT INTO loop_items (
            id, resource_type, device_id, task_id, metadata, created_at, updated_at
         ) SELECT 'history-' || n, 'execution', 'other-device', 'history-' || n,
            json_object('history', hex(zeroblob(4096))), '2026-01-01', '2026-01-01'
         FROM history;",
        )
        .unwrap();
    for index in 0..157 {
        let mut link = RuntimeTaskLink::new_pending(
            format!("task-{index}"),
            root.display().to_string(),
            format!("Task {index}"),
        );
        link.status = "done".into();
        link.updated_at = 100;
        link.interaction_status = (index < 10).then(|| "awaitingUserReply".into());
        // Import a cached snapshot without producing a lifecycle transition.
        handler.store.upsert_task(link);
    }
    let version = || {
        connection
            .query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))
            .unwrap()
    };
    let before = version();
    let started = Instant::now();
    #[cfg(unix)]
    let cpu_started = process_cpu_seconds();
    let project_index = CodexGlobalProjectIndex::from_test_payload(&Map::new());
    for _ in 0..6 {
        let response = handler
            .list_tasks_with_project_index(
                &json!({"preferCached":true, "pendingOnly":true}),
                &project_index,
                Instant::now(),
            )
            .await
            .unwrap();
        let count: usize = response["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .map(|workspace| workspace["tasks"].as_array().unwrap().len())
            .sum();
        assert_eq!(count, 10);
    }
    eprintln!(
        "inventory workload: 157 cached tasks, 2000 history rows, 6 reads, elapsed_ms={}",
        started.elapsed().as_millis()
    );
    #[cfg(unix)]
    eprintln!(
        "inventory cpu_seconds={:.6}",
        process_cpu_seconds() - cpu_started
    );
    assert_eq!(
        version(),
        before,
        "inventory reads must not mutate Issue storage"
    );
    // Lifecycle writes, unlike reads, must still project terminal status.
    let link = handler.local_task_link("task-0").unwrap();
    handler.project_runtime_link_status_now(&link);
    assert_eq!(
        store
            .get_task(&binding.cloud_project_id, &issue_id)
            .unwrap()
            .status
            .as_deref(),
        Some("in_review")
    );
    drop(connection);
    drop(store);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn binding_reconciles_only_its_own_runtime_task() {
    let (handler, root) = isolated_runtime_work_handler("new-binding-status");
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut candidates = Vec::new();
    for task_id in [
        "bound-claude",
        "unrelated-claude",
        "missing-task",
        "private-claude",
    ] {
        let binding = store
            .ensure_default_work_item_binding("device-1", task_id, task_id, "")
            .unwrap();
        candidates.push(binding);
        if task_id != "missing-task" {
            let mut link = RuntimeTaskLink::new_pending(
                task_id.to_owned(),
                root.display().to_string(),
                task_id.to_owned(),
            );
            link.runtime = "claude_code".to_owned();
            link.status = "done".to_owned();
            if task_id == "private-claude" {
                let mut request = ExecutionRequest::default();
                request
                    .extra
                    .insert("conversationContext".into(), json!("private_discussion"));
                link.runtime_handle["executionRequest"] = serde_json::to_value(request).unwrap();
            }
            handler.store.upsert_task(link);
        }
    }

    let status = |index: usize| {
        let binding = &candidates[index];
        store
            .get_task(
                &binding.cloud_project_id,
                binding.loop_item_id.as_deref().unwrap(),
            )
            .unwrap()
            .status
    };
    handler
        .reconcile_new_task_binding("other-device", "bound-claude")
        .await;
    handler
        .reconcile_new_task_binding("device-1", "missing-task")
        .await;
    assert_eq!(status(0).as_deref(), Some("inbox"));
    assert_eq!(status(2).as_deref(), Some("inbox"));
    handler
        .reconcile_new_task_binding("device-1", "bound-claude")
        .await;
    assert_eq!(status(0).as_deref(), Some("in_review"));
    assert_eq!(status(1).as_deref(), Some("inbox"));
    handler
        .reconcile_new_task_binding("device-1", "private-claude")
        .await;
    assert_eq!(status(3).as_deref(), Some("inbox"));
    drop(store);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn persisted_binding_projection_recovers_and_rejects_stale_acknowledgement() {
    let (mut handler, root) = isolated_runtime_work_handler("binding-recovery");
    let db = handler.task_store_path.as_ref();
    let legacy = root.join("unused-index.json");
    let store = LocalTaskStore::open(db).unwrap();
    handler.store = RuntimeWorkStore::open_device(legacy.clone(), db, true);
    let binding = store
        .ensure_default_work_item_binding("device-1", "native", "Native", "")
        .unwrap();
    handler.reconcile_bound_task_statuses().await;

    let mut task =
        RuntimeTaskLink::new_pending("native".into(), root.display().to_string(), "Native".into());
    task.runtime = "claude_code".to_owned();
    task.status = "running".to_owned();
    handler.store.upsert_task(task.clone());
    let earlier = store
        .due_binding_reconciliation("device-1", i64::MAX, false)
        .unwrap();
    assert_eq!(earlier.len(), 1);

    task.status = "done".to_owned();
    handler.store.upsert_task(task);
    assert_eq!(
        store
            .project_bound_task_status_if_current(
                "device-1",
                "native",
                "running",
                1,
                Some(&earlier[0].1)
            )
            .unwrap(),
        0
    );
    store
        .finish_binding_reconciliation("device-1", "native", &earlier[0].1, None)
        .unwrap();
    assert_eq!(
        store
            .due_binding_reconciliation("device-1", i64::MAX, false)
            .unwrap()
            .len(),
        1
    );

    handler.store = RuntimeWorkStore::open_device(legacy, db, false);
    // A process can still own the scheduler slot when the terminal turn commits.
    let (cancel, _cancelled) = oneshot::channel();
    let (_stop, stopped) = oneshot::channel();
    handler.active_local_executions.lock().unwrap().insert(
        "native".to_owned(),
        ActiveLocalExecution {
            delegation: None,
            platform_task: None,
            execution_id: 1,
            request: None,
            generated_user_start: None,
            stop_requested: false,
            stop_acknowledged: false,
            cancel,
            stopped,
            claude_approvals: Default::default(),
            codex_turn: None,
            native_turn_settled: false,
            settled: watch::channel(()).0,
            running_commands: Default::default(),
        },
    );
    handler.reconcile_bound_task_statuses().await;
    let issue = store
        .get_task(
            &binding.cloud_project_id,
            binding.loop_item_id.as_deref().unwrap(),
        )
        .unwrap();
    assert_eq!(issue.status.as_deref(), Some("in_review"));
    assert!(store
        .due_binding_reconciliation("device-1", i64::MAX, false)
        .unwrap()
        .is_empty());
    drop(handler);
    drop(store);
    let _ = fs::remove_dir_all(root);
}
