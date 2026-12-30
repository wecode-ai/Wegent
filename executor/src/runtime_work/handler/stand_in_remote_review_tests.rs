use super::*;
use crate::local::app_ipc::AppIpcServer;

fn prepare_owner_review(handler: &RuntimeWorkRpcHandler) {
    *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
        backend_url: "http://127.0.0.1:1".into(),
        auth_token: "fixture-session".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    });
    handler.ensure_memory_review_arrangements().unwrap();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "owner-history".into(),
        created_at: 1,
        updated_at: 1,
        runtime_handle: json!({
            "origin":{"type":"stand_in_identity","userId":7,"deviceId":"device","standInId":"@primary"},
            "executionRequest":{"user_id":7}
        }),
        ..Default::default()
    });
}

#[tokio::test]
async fn remote_worker_discovers_only_its_owners_due_memory_review() {
    let root = tempfile::tempdir().unwrap();
    let handler = handler(root.path());
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    for user in [7, 8] {
        store.materialize_implicit_primary(user, "device").unwrap();
    }
    prepare_owner_review(&handler);
    let start = |owner| {
        let entry = handler
            .automation_store
            .for_assistant_calendar(owner)
            .list()
            .pop()
            .unwrap();
        handler
            .automation_store
            .start_manual_run(&entry.id)
            .unwrap()
            .1
    };
    let owned = start(7);
    let foreign = start(8);
    let ordinary = due(&handler);
    let socket = AppIpcServer::new()
        .with_personal_coordination_owner(7)
        .with_runtime_work_handler(handler.clone());
    let discovered = socket
        .dispatch("runtime.coordination.contexts", json!({}))
        .await
        .unwrap();
    let contexts = discovered["contexts"].as_array().unwrap();
    assert_eq!(contexts.len(), 2, "{discovered}");
    let context = contexts
        .iter()
        .find(|c| c["id"] == "arrangements:7")
        .unwrap();
    let snapshot = socket
        .dispatch(
            "runtime.coordination.snapshot",
            json!({"contextId":context["id"],"revision":context["revision"]}),
        )
        .await
        .unwrap();
    assert_eq!(snapshot["events"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["events"][0]["id"], owned.id);
    assert_eq!(
        socket
            .dispatch(
                "runtime.coordination.snapshot",
                json!({"contextId":"arrangements:8"})
            )
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        socket
            .dispatch(
                "runtime.coordination.commit",
                json!({
                    "contextId":"arrangements:7","snapshotId":"unscoped","actions":[]
                })
            )
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    insert_receipt(&handler, &owned, CommandState::Queued);
    let commit = json!({"contextId":"arrangements:7","snapshotId":snapshot["id"],
        "actions":[{"kind":"dispatch_arrangement","eventIds":[owned.id]}]});
    let receipt = socket
        .dispatch("runtime.coordination.commit", commit.clone())
        .await
        .unwrap();
    assert_eq!(
        socket
            .dispatch("runtime.coordination.commit", commit)
            .await
            .unwrap(),
        receipt
    );
    assert_eq!(
        handler.automation_store.get_run(&owned.id).unwrap().status,
        AutomationRunStatus::Running
    );
    assert_eq!(store.stand_in_actions(7).unwrap().len(), 1);
    for run in [ordinary, foreign] {
        assert_eq!(
            handler.automation_store.get_run(&run.id).unwrap().status,
            AutomationRunStatus::Pending
        );
    }
}

#[tokio::test]
#[ignore = "requires the platform connection-runtime delivery; run in Test Executor CI"]
#[allow(clippy::await_holding_lock)] // Isolate model discovery and the worker home.
async fn packaged_worker_routes_due_memory_review_without_personal_intake() {
    use crate::runtime_work::connection_service::{run_delivery, Worker};

    let executable = PathBuf::from(std::env::var_os("WEGENT_TEST_COORDINATION_EXECUTOR").unwrap());
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _workspace = ScalarEnv::set(
        "WEGENT_STANDALONE_WORKSPACE_ROOT",
        root.path().to_str().unwrap(),
    );
    let (mut handler, _models) = memory_review_handler(root.path());
    handler.worktrees = WorktreeManager::new(root.path().join("worktrees.json"));
    for (method, response) in [
        (
            "thread_start",
            json!({"thread":{"id":"review-thread","modelProvider":"openai"}}),
        ),
        (
            "turn_start",
            json!({"turn":{"id":"review-turn","status":"inProgress","items":[]}}),
        ),
    ] {
        fs::write(
            root.path().join(format!("{method}.json")),
            response.to_string(),
        )
        .unwrap();
    }
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    store.materialize_implicit_primary(7, "device").unwrap();
    let mut settings = store.personal_stand_in(7, "device").unwrap();
    settings["primary"]["selfLearningEnabled"] = json!(true);
    settings["primary"]["model"] =
        json!({"runtime":"codex","provider":"openai","model_id":"review-default"});
    store.save_personal_stand_in(7, "device", settings).unwrap();
    prepare_owner_review(&handler);
    let entry = handler.automation_store.list().pop().unwrap();
    let (_, run) = handler
        .automation_store
        .start_manual_run(&entry.id)
        .unwrap();
    let server = AppIpcServer::new().with_runtime_work_handler(handler.clone());
    let data = root.path().join("connections");
    let worker = run_delivery(&server, &executable, &data, 7, Worker::Coordinator);
    // Observe the durable scheduling decision before the device-registration boundary.
    let gate = handler.task_send_gate(&format!("automation-operation:{}", entry.id));
    let dispatch = gate.lock().await;
    tokio::pin!(worker);
    let committed = async {
        loop {
            if let Some(action) = store.pending_stand_in_actions(7).unwrap().first() {
                assert_eq!(action["kind"], "run_arrangement");
                assert_eq!(action["arguments"]["runId"], run.id);
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    };
    tokio::select! {
        result = &mut worker => panic!("remote worker exited: {result:?}"),
        result = tokio::time::timeout(Duration::from_secs(12), committed) =>
            result.expect("remote worker did not commit the due memory review"),
    }

    // Protocol integration after dispatch: the same placement relay as the personal worker test.
    let _placement = super::super::super::stand_in_lifecycle::fixture_execution_placement_relay(
        &handler,
        "http://127.0.0.1:1".into(),
        7,
        "device",
        &["@primary"],
        true,
    );
    drop(dispatch);
    let accepted = async {
        loop {
            let current = handler.automation_store.get_run(&run.id).unwrap();
            match current.status {
                AutomationRunStatus::Pending => tokio::time::sleep(Duration::from_millis(25)).await,
                AutomationRunStatus::Running => break,
                _ => panic!(
                    "review did not start: {:?} {:?}",
                    current.status, current.error
                ),
            }
        }
    };
    tokio::select! {
        result = worker => panic!("remote worker exited: {result:?}"),
        result = tokio::time::timeout(Duration::from_secs(12),accepted) =>
            result.expect("remote worker left the due memory review pending"),
    }
    let task = run.coordination.unwrap().task_id;
    let link = handler
        .local_task_link(&task)
        .expect("accepted review task");
    assert_eq!(link.runtime_handle["origin"]["memoryReview"], true);
    assert_eq!(link.runtime_handle["origin"]["userId"], 7);
}

#[test]
fn a_locally_enabled_role_provisions_review_when_the_primary_is_paused() {
    for device in ["device", "registered-device"] {
        let root = tempfile::tempdir().unwrap();
        let handler = handler(root.path())
            .with_backend_device_route(Arc::new(Mutex::new(Some("registered-device".into()))));
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        store.materialize_implicit_primary(7, "device").unwrap();
        let mut settings = store.personal_stand_in(7, "device").unwrap();
        settings["roles"] = json!([crate::test_env::stand_in_role("other")]);
        settings["primary"]["enabled"] = json!(false);
        settings["roles"][0]["enabled"] = json!(true);
        settings["roles"][0]["selfLearningEnabled"] = json!(true);
        let mut saved = store.save_personal_stand_in(7, "device", settings).unwrap();
        handler.ensure_memory_review_arrangements().unwrap();
        assert!(handler.automation_store.list().is_empty());

        saved["roles"][0]["executionDeviceId"] = json!(device);
        store.save_personal_stand_in(7, "device", saved).unwrap();
        handler.ensure_memory_review_arrangements().unwrap();
        assert_eq!(handler.automation_store.list().len(), 1, "{device}");
    }
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // Isolate process-wide model discovery settings.
async fn memory_review_due_skips_empty_history_and_routes_changed_history_independently() {
    let _lock = crate::test_env::lock();
    for changed_history in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let (handler, _claude_home) = memory_review_handler(root.path());
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        store.materialize_implicit_primary(7, "device").unwrap();
        handler.ensure_memory_review_arrangements().unwrap();
        let mut settings = store.personal_stand_in(7, "device").unwrap();
        settings["primary"]["enabled"] = json!(false);
        store.save_personal_stand_in(7, "device", settings).unwrap();
        let entries = handler.automation_store.list();
        assert_eq!(entries.len(), 1);
        let entry = &entries[0];
        assert_eq!(
            entry.task_request["standInCalendar"]["template"],
            "memory_review"
        );
        assert!(matches!(
            entry.conversation_mode,
            ConversationMode::Independent
        ));
        if changed_history {
            handler.upsert_local_task(RuntimeTaskLink {
                local_task_id: "original-user-conversation".into(),
                runtime_handle: json!({
                    "origin":{"type":"stand_in_identity","userId":7,"deviceId":"device","standInId":"@primary"},
                    "executionRequest":{"user_id":7}
                }),
                ..Default::default()
            });
        }
        let run = handler
            .automation_store
            .due(entry.next_run_at.unwrap())
            .unwrap()
            .pop()
            .unwrap()
            .1;
        let contexts = handler.arrangement_contexts(&store).unwrap();
        let events = store.stand_in_events(7).unwrap();
        let saved = handler
            .automation_store
            .list_runs(Some(&entry.id))
            .pop()
            .unwrap();
        if !changed_history {
            assert!(contexts.is_empty());
            assert!(events.is_empty());
            assert_eq!(saved.status, AutomationRunStatus::Succeeded);
            assert!(saved.task_id.is_none());
            assert!(handler.local_task_links(true).is_empty());
            continue;
        }
        assert_eq!(saved.status, AutomationRunStatus::Pending);
        assert!(events.is_empty());
        assert_eq!(contexts.len(), 1);
        let snapshot = handler
            .coordination_rpc(
                "runtime.coordination.snapshot",
                json!({"contextId":contexts[0]["id"],"revision":contexts[0]["revision"]}),
            )
            .await
            .unwrap();
        assert_eq!(snapshot["events"][0]["id"], run.id);
        assert_eq!(snapshot["events"][0]["kind"], "schedule_due");
        assert_eq!(snapshot["events"][0]["arrangement"], true);
        let (prepared, _) = handler
            .prepare_stand_in_schedule(entry, json!({"message":entry.prompt}))
            .await
            .unwrap();
        assert_eq!(prepared["origin"]["memoryReview"], true);
        assert_eq!(prepared["origin"]["type"], "stand_in_schedule");
        assert_eq!(prepared["origin"]["automationId"], entry.id);
        assert_eq!(handler.local_task_links(true).len(), 1);
        assert_ne!(
            run.coordination.unwrap().task_id,
            "original-user-conversation"
        );
        handler.arrangement_contexts(&store).unwrap();
        assert!(store.stand_in_events(7).unwrap().is_empty());
        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn personal_calendar_releases_only_the_next_day_after_the_original_command_settles() {
    let root = tempfile::tempdir().unwrap();
    let first = handler(root.path());
    let store = LocalTaskStore::open(first.task_store_path.as_ref()).unwrap();
    store.materialize_implicit_primary(7, "device").unwrap();
    let mut entry = automation();
    entry.task_request["standInCalendar"] = json!({});
    entry.schedule =
        serde_json::from_value(json!({"type":"cron","expression":"0 23 * * *"})).unwrap();
    entry.timezone = "Asia/Shanghai".into();
    first.automation_store.create(entry).unwrap();
    let next = || {
        let at = first
            .automation_store
            .get("once")
            .unwrap()
            .next_run_at
            .unwrap();
        first.automation_store.due(at).unwrap().pop().unwrap()
    };
    let (_, original) = next();
    let (_, tomorrow) = next();
    let (_, last) = next();
    first
        .automation_store
        .mark_running(
            &original.id,
            original.coordination.as_ref().unwrap().task_id.clone(),
        )
        .unwrap();
    drop(first);

    let restored = handler(root.path());
    let discover = |user| {
        *restored.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: "http://127.0.0.1:1".into(),
            auth_token: "fixture-session".into(),
            authenticated_user_id: Some(user),
            ..Default::default()
        });
        restored.personal_coordination_rpc(user, "runtime.coordination.contexts", json!({}))
    };
    let snapshot = |context: &Value| {
        restored.personal_coordination_rpc(
            7,
            "runtime.coordination.snapshot",
            json!({"contextId":"personal:7","revision":context["contexts"][0]["revision"]}),
        )
    };
    let mut later = original.clone();
    later.id = "later-turn".into();
    discover(8).await.unwrap();
    assert!(store.stand_in_events(7).unwrap().is_empty());
    discover(7).await.unwrap();
    assert!(restored.automation_store.calendar_running("once").unwrap());
    insert_receipt(&restored, &original, CommandState::Started);
    insert_receipt(&restored, &later, CommandState::Settled);
    let live = discover(7).await.unwrap();
    assert_eq!(snapshot(&live).await.unwrap()["events"], json!([]));
    insert_receipt(&restored, &original, CommandState::Settled);
    insert_receipt(&restored, &later, CommandState::Failed);
    discover(8).await.unwrap();
    assert!(restored.automation_store.calendar_running("once").unwrap());
    let ready = discover(7).await.unwrap();
    assert_eq!(
        restored
            .automation_store
            .get_run(&original.id)
            .unwrap()
            .status,
        AutomationRunStatus::Succeeded
    );
    let events = store.stand_in_events(7).unwrap();
    assert_eq!(events.iter().filter(|e| e["kind"] == "calendar").count(), 2);
    let event_id =
        |run: &AutomationRun| events.iter().find(|e| e["runId"] == run.id).unwrap()["id"].clone();
    let routed = snapshot(&ready).await.unwrap();
    assert_eq!(routed["events"].as_array().unwrap().len(), 1);
    assert_eq!(routed["events"][0]["id"], event_id(&tomorrow));
    // A failed dispatch keeps its original claim across polls. Once the run
    // settles it must no longer reserve every subsequent calendar occurrence.
    let fail_dispatch = |run: &AutomationRun, batch: &str| {
        store
            .save_stand_in_processing_state(7, &json!({"batchId":batch}))
            .unwrap();
        let mut action = store
            .queue_stand_in_action(
                7,
                "device",
                batch,
                "create_work",
                json!({"eventIds":[event_id(run)],"roleId":"@primary"}),
            )
            .unwrap();
        action["status"] = json!("failed");
        store.save_stand_in_action(7, &action).unwrap();
    };
    fail_dispatch(&tomorrow, "failed-batch");
    assert_eq!(snapshot(&ready).await.unwrap()["events"], json!([]));
    insert_receipt(&restored, &tomorrow, CommandState::Queued);
    restored.reconcile_arrangement(&tomorrow).await.unwrap();
    assert_eq!(snapshot(&ready).await.unwrap()["events"], json!([]));
    insert_receipt(&restored, &tomorrow, CommandState::Settled);
    discover(7).await.unwrap();
    discover(7).await.unwrap();
    let routed = snapshot(&ready).await.unwrap();
    assert_eq!(routed["events"].as_array().unwrap().len(), 1);
    assert_eq!(routed["events"][0]["id"], event_id(&last));
    // Old executors could leave the dispatch pending after recording the failed
    // start. The user may have archived that task before installing the fix.
    let binding = last.coordination.as_ref().unwrap();
    let mut link = RuntimeTaskLink {
        local_task_id: binding.task_id.clone(),
        runtime_handle: json!({"executionRequest":{"standInSchedule":{
            "id":last.automation_id,"runId":last.id,"userId":7,
            "version":binding.automation_version,"roleId":binding.role_id
        }}}),
        ..Default::default()
    };
    apply_local_task_failure(
        &mut link,
        &AppIpcError::new("runtime_queue_failed", "unknown"),
    );
    link.status = "archived".into();
    restored.upsert_local_task(link.clone());
    assert!(!restored.recover_pending_calendar_claim(&last, 7).unwrap());
    link.runtime_handle["startupFailure"]["code"] = json!("runtime_schedule_capacity");
    restored.upsert_local_task(link);
    assert!(!restored.recover_pending_calendar_claim(&last, 8).unwrap());
    fail_dispatch(&last, "archived-batch");
    // Failed recovery must preserve the claim without failing the entire snapshot.
    let temp = root.path().join("automations.json.tmp");
    std::fs::create_dir(&temp).unwrap();
    assert_eq!(snapshot(&ready).await.unwrap()["events"], json!([]));
    assert_eq!(
        restored.automation_store.get_run(&last.id).unwrap().status,
        AutomationRunStatus::Pending
    );
    assert!(store
        .claimed_stand_in_event_ids(7)
        .unwrap()
        .contains(event_id(&last).as_str().unwrap()));
    std::fs::remove_dir(temp).unwrap();
    assert_eq!(snapshot(&ready).await.unwrap()["events"], json!([]));
    let recovered = restored.automation_store.get_run(&last.id).unwrap();
    assert_eq!(recovered.status, AutomationRunStatus::NeedsAttention);
    assert!(restored.calendar_claim_released(&recovered, 7));
    assert!(store
        .stand_in_events(7)
        .unwrap()
        .iter()
        .any(|e| e["runId"] == last.id && e["status"] == "cancelled"));
    assert_eq!(restored.command_journal.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn rejected_calendar_dispatch_without_a_receipt_settles_the_run() {
    let root = tempfile::tempdir().unwrap();
    let handler = handler(root.path());
    let run = due(&handler);
    let mut entry = handler.automation_store.get("once").unwrap();
    entry.prompt = "Changed before admission".into();
    handler.automation_store.update(entry).unwrap();

    let error = handler
        .dispatch_arrangement(&run, &json!({}))
        .await
        .unwrap_err();

    let settled = handler.automation_store.get_run(&run.id).unwrap();
    assert_eq!(settled.status, AutomationRunStatus::NeedsAttention);
    assert_eq!(settled.error, Some(error.message));
    assert!(settled.task_id.is_none());
    assert!(handler.calendar_claim_released(&settled, 7));
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // Isolate the scheduled task's workspace.
async fn calendar_capacity_rejection_releases_the_claim_without_a_receipt() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _workspace = ScalarEnv::set(
        "WEGENT_STANDALONE_WORKSPACE_ROOT",
        root.path().to_str().unwrap(),
    );
    let mut handler = handler(root.path());
    queue_stand_in_turns(&mut handler, root.path());
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    store.materialize_implicit_primary(7, "device").unwrap();
    let settings = store.personal_stand_in(7, "device").unwrap();
    let mut entry = automation();
    entry.task_request["standInCalendar"] = json!({});
    handler.automation_store.create(entry).unwrap();
    let (_, run) = handler
        .automation_store
        .due(chrono::Utc::now())
        .unwrap()
        .pop()
        .unwrap();

    let error = handler
        .dispatch_arrangement(&run, &settings)
        .await
        .unwrap_err();

    assert_eq!(error.code, "runtime_schedule_capacity");
    assert_eq!(
        handler.arrangement_receipt(&run).await.unwrap_err().code,
        "not_found"
    );
    let stored = handler.automation_store.get_run(&run.id).unwrap();
    assert_eq!(stored.status, AutomationRunStatus::NeedsAttention);
    assert_eq!(stored.error, Some(error.message));
    assert!(stored.task_id.is_none());
    assert!(handler.calendar_claim_released(&stored, 7));
}

#[tokio::test]
async fn rejected_calendar_account_releases_the_claim_without_a_command() {
    let root = tempfile::tempdir().unwrap();
    let handler = handler(root.path());
    let run = due(&handler);
    let mut entry = handler.automation_store.get("once").unwrap();
    entry.conversation_mode = ConversationMode::Independent;
    entry.task_request["standInOwner"]["accountScope"] = json!({});
    let result = handler
        .admit_arrangement(entry, json!({"runtime":"claude_code"}))
        .await;
    let error = handler
        .finish_arrangement_dispatch(
            &run,
            result.map(|_| ()),
            handler.arrangement_receipt(&run).await,
        )
        .unwrap_err();
    assert_eq!(error.code, "permission_denied");
    assert!(handler.command_journal.lock().unwrap().is_empty());
    let stored = handler.automation_store.get_run(&run.id).unwrap();
    assert!(stored.task_id.is_none());
    assert!(handler.calendar_claim_released(&stored, 7));
}

#[test]
fn unconfirmed_calendar_dispatch_keeps_the_claim_and_original_error() {
    let root = tempfile::tempdir().unwrap();
    let handler = handler(root.path());
    let run = due(&handler);
    for code in ["lookup_failed", "not_found"] {
        let result = handler.finish_arrangement_dispatch(
            &run,
            Err(DispatchFailure::Unconfirmed(AppIpcError::new(
                "ipc",
                "lost response",
            ))),
            Err(AppIpcError::new(code, "receipt unavailable")),
        );
        assert_eq!(result.unwrap_err().code, "ipc");
        let stored = handler.automation_store.get_run(&run.id).unwrap();
        assert!(!handler.calendar_claim_released(&stored, 7));
    }
    let stored = handler.automation_store.get_run(&run.id).unwrap();
    assert_eq!(stored.status, AutomationRunStatus::NeedsAttention);
    insert_receipt(&handler, &run, CommandState::RecoveryRequired);
    assert!(!handler.calendar_claim_released(&stored, 7));
    insert_receipt(&handler, &run, CommandState::Settled);
    assert!(handler.calendar_claim_released(&stored, 7));
    assert!(!handler.calendar_claim_released(&stored, 8));
}

#[test]
fn personal_calendar_retries_failed_write_without_blocking_other_arrangements() {
    let root = tempfile::tempdir().unwrap();
    let first = handler(root.path());
    let store = LocalTaskStore::open(first.task_store_path.as_ref()).unwrap();
    let db = rusqlite::Connection::open(first.task_store_path.as_ref()).unwrap();
    let schedule = |id: &str| {
        let mut entry = automation();
        entry.id = id.to_owned();
        entry.task_request["standInCalendar"] = json!({});
        first.automation_store.create(entry).unwrap();
        first
            .automation_store
            .due(chrono::Utc::now())
            .unwrap()
            .pop()
            .unwrap()
            .1
    };
    let original = schedule("original");
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    first.enqueue_personal_calendar(7, &store).unwrap();
    assert_eq!(
        first.automation_store.get_run(&original.id).unwrap().status,
        AutomationRunStatus::Pending
    );
    assert!(store.stand_in_events(7).unwrap().is_empty());
    db.execute_batch("ROLLBACK").unwrap();
    let other = schedule("independent");
    first.enqueue_personal_calendar(7, &store).unwrap();
    let events = store.stand_in_events(7).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["runId"], other.id);
    drop(first);

    // Restart clears the transient delay and rebuilds both pending occurrences.
    let restored = handler(root.path());
    for _ in 0..2 {
        restored.enqueue_personal_calendar(7, &store).unwrap();
    }
    let events = store.stand_in_events(7).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(
        events.iter().filter(|e| e["runId"] == original.id).count(),
        1
    );
}
