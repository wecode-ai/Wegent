use super::*;

#[tokio::test]
async fn calendar_due_routes_directly_with_contents_regardless_of_legacy_timing_policy() {
    for immediate in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let handler = handler(root.path());
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "device").unwrap();
        settings["primary"] = json!({"enabled":true,"prompt":"","preferences":"","calendar":{"policy":{"automatic":true,"askBeforeAct":true,"immediate":immediate}}});
        store.save_personal_stand_in(7, "device", settings).unwrap();
        let mut entry = automation();
        entry.task_request["standInCalendar"] = json!({});
        handler.automation_store.create(entry).unwrap();
        let run = handler
            .automation_store
            .due(chrono::Utc::now())
            .unwrap()
            .pop()
            .unwrap()
            .1;
        let entry = handler.automation_store.get("once").unwrap();
        let (prepared, _) = handler
            .prepare_stand_in_schedule(&entry, json!({"message":entry.prompt}))
            .await
            .unwrap();
        assert_eq!(prepared["title"], "Review");
        assert_eq!(prepared["message"], "Review progress");
        let contexts = handler
            .coordination_rpc("runtime.coordination.contexts", json!({}))
            .await
            .unwrap();
        let contexts = contexts["contexts"].as_array().unwrap();
        assert_eq!(contexts.len(), 1);
        let context = &contexts[0];
        assert_eq!(context["id"], "personal:7");
        assert_eq!(context["needsProcessing"], true);
        handler.arrangement_contexts(&store).unwrap();
        let events = store.stand_in_events(7).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["kind"], "calendar");
        assert_eq!(events[0]["message"]["text"], "Review progress");
        assert_eq!(events[0]["runId"], run.id);
        assert!(handler.local_task_links(true).is_empty());
        let snapshot = handler
            .coordination_rpc(
                "runtime.coordination.snapshot",
                json!({"contextId":"personal:7","revision":context["revision"]}),
            )
            .await
            .unwrap();
        assert_eq!(snapshot["events"][0]["processingMode"], "immediate");
        assert_eq!(
            snapshot["events"][0]["dispatch"],
            json!({"roleId":"@primary"})
        );
        let mut changed = handler.automation_store.get("once").unwrap();
        changed.prompt = "Updated event".into();
        handler.automation_store.update(changed).unwrap();
        let role = json!({"id":"@primary","userId":7});
        assert_eq!(
            handler
                .calendar_intake_run(&role, &events[0])
                .unwrap_err()
                .code,
            "source_removed"
        );
    }
}

#[test]
fn a_calendar_enqueue_failure_does_not_block_other_calendar_runs() {
    let root = tempfile::tempdir().unwrap();
    let handler = handler(root.path());
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    rusqlite::Connection::open(handler.task_store_path.as_ref()).unwrap().execute_batch(
        "CREATE TRIGGER reject_bad_calendar BEFORE INSERT ON loop_items WHEN NEW.resource_type='stand_in_event' AND json_extract(NEW.metadata,'$.automationId')='bad' BEGIN SELECT RAISE(ABORT,'injected calendar enqueue failure'); END;"
    ).unwrap();
    for id in ["bad", "good"] {
        let mut entry = automation();
        entry.id = id.into();
        entry.task_request["standInCalendar"] = json!({});
        handler.automation_store.create(entry).unwrap();
    }
    handler.automation_store.due(chrono::Utc::now()).unwrap();
    assert!(handler.arrangement_contexts(&store).unwrap().is_empty());
    assert!(handler.arrangement_contexts(&store).unwrap().is_empty());
    let events = store.stand_in_events(7).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["automationId"], "good");
    let runs = handler.automation_store.list_runs(None);
    let bad = runs.iter().find(|run| run.automation_id == "bad").unwrap();
    assert_eq!(bad.status, AutomationRunStatus::NeedsAttention);
    assert!(bad
        .error
        .as_deref()
        .unwrap()
        .contains("injected calendar enqueue failure"));
    assert_eq!(
        runs.iter()
            .find(|run| run.automation_id == "good")
            .unwrap()
            .status,
        AutomationRunStatus::Pending
    );
}

#[tokio::test]
async fn personal_worker_recovers_only_its_own_due_calendar_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let first = handler(root.path());
    let mut entry = automation();
    entry.task_request["standInCalendar"] = json!({});
    first.automation_store.create(entry).unwrap();
    let (_, run) = first
        .automation_store
        .due(chrono::Utc::now())
        .unwrap()
        .pop()
        .unwrap();
    drop(first);
    let mut restored = handler(root.path());
    let store = LocalTaskStore::open(restored.task_store_path.as_ref()).unwrap();
    for user in [8, 7, 7] {
        restored.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url: "http://localhost".into(),
            auth_token: "fixture".into(),
            authenticated_user_id: Some(user),
            ..Default::default()
        })));
        restored
            .personal_coordination_rpc(user, "runtime.coordination.contexts", json!({}))
            .await
            .unwrap();
        assert!(store.stand_in_events(8).unwrap().is_empty());
        let events = store.stand_in_events(7).unwrap();
        if user == 8 {
            assert!(events.is_empty());
        } else {
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["runId"], run.id);
        }
    }
}
