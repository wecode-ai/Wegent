use super::*;

#[test]
fn only_fully_observable_pages_prove_rework_coverage() {
    let source = json!({"roleId":"@primary","source":{"kind":"direct","enabledAfter":"1970-01-01T00:00:01Z"}});
    let page =
        json!({"reviewCoverage":"complete","messages":[{"author":"owner","truncated":false}]});
    let evaluate = |source: &Value, page: &Value| coverage_since(source, 0, 2000, page).unwrap();
    assert_eq!(evaluate(&source, &page), Some(1000));
    let mut group = source.clone();
    group["source"]["kind"] = json!("group");
    assert_eq!(
        evaluate(&group, &json!({"reviewCoverage":"partial","messages":[]})),
        None
    );
    assert_eq!(evaluate(&group, &page), Some(1000));
    assert_eq!(evaluate(&source, &json!({"messages":[]})), None);
    for mut page in [
        json!({"messages":[],"coverageGap":{"through":1300}}),
        json!({"messages":[],"priorContextPartial":true}),
        json!({"messages":[],"priorContextUnavailable":"timeout"}),
        json!({"messages":[{"author":"unknown"}]}),
        json!({"messages":[{"author":"owner","truncated":true}]}),
    ] {
        page["reviewCoverage"] = json!("complete");
        assert_eq!(evaluate(&source, &page), None);
    }
}

#[tokio::test]
async fn evidence_page_requires_live_same_run_source_and_learning_grant() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.automation_store = AutomationStore::new(root.path().join("automations.json"));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    store.materialize_implicit_primary(7, "mac").unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["primary"]["connections"] = json!([{"providerId":crate::task_runtime::personal_stand_in::DINGTALK_PROVIDER,
        "kind":"direct","profile":"work","id":"one","name":"One",
        "policy":{"automatic":false,"askBeforeAct":true}}]);
    let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    assert!(handler
        .training_connection_sources(&store, 7)
        .unwrap()
        .is_empty());
    settings["primary"]["selfLearningEnabled"] = json!(true);
    let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let binding = handler
        .training_connection_sources(&store, 7)
        .unwrap()
        .pop()
        .unwrap();
    let source = source_id(&binding);
    let review = handler
        .automation_store
        .create(crate::runtime_work::automations::memory_review(7, "mac").unwrap())
        .unwrap();
    let (_, run) = handler
        .automation_store
        .start_manual_run(&review.id)
        .unwrap();
    let task = run.coordination.as_ref().unwrap().task_id.clone();
    handler.upsert_local_task(RuntimeTaskLink {local_task_id:task.clone(),runtime_handle:json!({
        "origin":{"type":"stand_in_schedule","memoryReview":true,"userId":7,"deviceId":"mac","standInId":"@primary","automationId":review.id},
        "executionRequest":{"user_id":7,"standInSchedule":{"id":review.id,"version":review.version,"runId":run.id}}
    }),..Default::default()});
    let identity = StandInMcpIdentity {
        task_id: task,
        user: 7,
        device: "mac".into(),
        role: Some("@primary".into()),
        work: None,
        ask_before_act: true,
        coordinator_batch: None,
        project: None,
        review: false,
        memory_review: true,
        readonly_worker: false,
    };
    let through = run.scheduled_for.timestamp_millis();
    assert_eq!(
        handler
            .unfinished_training_connections(&store, 7, through)
            .unwrap(),
        1
    );
    // A provider scan in progress must never hold up either inventory page.
    let scan_gate = handler.task_send_gate(&format!("training-preflight:{}", run.id));
    let scan_guard = scan_gate.lock().await;
    let local_page = handler
        .append_training_sources(
            &store,
            &identity,
            &json!({}),
            json!({"items":[{"taskId":"local","kind":"task"}],"hasMore":false}),
        )
        .await
        .unwrap();
    assert_eq!(local_page["nextCursor"], LIST_PREFIX);
    assert_eq!(local_page["items"][0]["taskId"], "local");
    let uncached = tokio::time::timeout(
        Duration::from_secs(3),
        handler.memory_progress_operation(
            &identity,
            "list_memory_sources",
            &json!({"cursor":local_page["nextCursor"]}),
        ),
    )
    .await
    .expect("The connection inventory must not wait for the scan")
    .unwrap();
    assert_eq!(uncached["items"][0]["taskId"], source);
    assert!(handler.training_preflights.lock().unwrap().is_empty());
    drop(scan_guard);
    let page = json!({"messages":[{"id":"response","author":"owner","content":"Please include the original date."}],"hasMore":false});
    let (_, token) = handler
        .capture_training_page(&store, 7, &binding, &run.id, through, page)
        .await
        .unwrap();
    handler.training_preflights.lock().unwrap().insert(
        run.id.clone(),
        TrainingPreflight {
            pages: BTreeMap::from([(source.clone(), token.clone())]),
            ..Default::default()
        },
    );
    assert!(handler
        .connection_training_due(&store, 7, &run, || panic!(
            "Ready connection must not scan local history"
        ))
        .unwrap());
    let listed = handler
        .memory_progress_operation(&identity, "list_memory_sources", &json!({}))
        .await
        .unwrap();
    assert!(listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["taskId"] == source && item["trainingEligible"] == true));
    let args = json!({"taskId":source});
    let read = handler
        .memory_progress_operation(&identity, "next_memory_page", &args)
        .await
        .unwrap();
    assert_eq!(read["readyToComplete"], true);
    assert_eq!(read["readArguments"]["pageToken"], token);
    assert_eq!(
        store.memory_review_progress(7, &source).unwrap()["completedThrough"],
        0
    );
    assert!(handler
        .cached_training_page("another-run", &source, &token)
        .await
        .is_err());
    assert!(handler
        .cached_training_page(&run.id, "another-grant", &token)
        .await
        .is_err());
    let mut reference = json!({"id":"response","excerpt":"original date","readArguments":{"taskId":source,"pageToken":token}});
    assert_eq!(
        handler
            .verified_connection_training_message(&identity, &source, &reference)
            .await
            .unwrap()
            .1["author"],
        "owner"
    );
    reference["excerpt"] = json!("invented");
    assert!(handler
        .verified_connection_training_message(&identity, &source, &reference)
        .await
        .is_err());
    reference["excerpt"] = json!("original date");
    let (_, duplicate) = handler.capture_training_page(&store, 7, &binding, &run.id, through, json!({"messages":[
        {"id":"response","content":"original date"},{"id":"response","content":"different content"}
    ]})).await.unwrap();
    let mut ambiguous = reference.clone();
    ambiguous["readArguments"]["pageToken"] = json!(duplicate);
    assert!(handler
        .verified_connection_training_message(&identity, &source, &ambiguous)
        .await
        .is_err());
    settings["primary"]["selfLearningEnabled"] = json!(false);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    assert!(handler
        .memory_progress_operation(&identity, "complete_memory_source", &args)
        .await
        .is_err());
    assert!(handler
        .verified_connection_training_message(&identity, &source, &reference)
        .await
        .is_err());
    assert!(store.memory_review_progress(7, &source).unwrap()["completedThrough"] == 0);
    assert_eq!(
        handler
            .unfinished_training_connections(&store, 7, through)
            .unwrap(),
        0
    );
    assert!(!handler
        .connection_training_due(&store, 7, &run, || Ok(false))
        .unwrap());
    assert_eq!(
        handler.automation_store.get_run(&run.id).unwrap().status,
        AutomationRunStatus::Succeeded
    );
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // The connection host is process-wide.
async fn preflight_retains_verified_examples_even_if_review_stops_before_connections() {
    use crate::task_runtime::personal_stand_in::DINGTALK_PROVIDER;
    let _guard = crate::test_env::lock();
    verify_scheduled_examples(DINGTALK_PROVIDER, "group", "all-messages").await;
    verify_scheduled_examples("example/support", "ticket", "default").await;
}

async fn verify_scheduled_examples(provider: &str, kind: &str, collection: &str) {
    use super::super::command_journal::CommandState;
    use super::super::stand_in_arrangements::tests::insert_receipt;
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.command_journal = Arc::new(Mutex::new(Default::default()));
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.automation_store = AutomationStore::new(root.path().join("automations.json"));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    store.materialize_implicit_primary(7, "mac").unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    let mut role = crate::test_env::stand_in_role("mac");
    role["enabled"] = json!(true);
    role["selfLearningEnabled"] = json!(true);
    role["prompt"] = json!("Keep it");
    role["selfLearningModel"] = json!({"model":{
        "runtime":"codex","source":"native","provider":"local-review","model_id":"local-model:review"
    }});
    let (_, model) =
        super::super::stand_in_ghost_evaluation::tests::review_model_fixture(&handler).await;
    role["connections"] = json!([{"providerId":provider,"profile":"work","kind":kind,
        "id":"group","name":"Support","collectionKey":collection,
        "policy":{"automatic":false,"askBeforeAct":true}}]);
    settings["roles"] = json!([role]);
    let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let at = chrono::Utc::now().to_rfc3339();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    handler
        .configure_connection_host(json!({
            "url":format!("http://{address}/wework/connections/v1/rpc"),"token":"a".repeat(64),
            "reviewHistoryProviders":[{"providerId":provider,"resourceKinds":[kind]}]
        }))
        .unwrap();
    let binding = handler
        .training_connection_sources(&store, 7)
        .unwrap()
        .pop()
        .unwrap();
    let source = source_id(&binding);
    let mut items = vec![];
    for i in 0..5 {
        let question = format!("q{i}");
        items.push(
            json!({"id":question,"author":"participant","conversationId":"group","at":at,
            "text":format!("Request {i}"),"truncated":i==3}),
        );
        items.push(
            json!({"id":format!("r{i}"),"author":"owner","conversationId":"group",
            "at":at,"quotedMessageId":question,"text":format!("Answer {i}")}),
        );
    }
    items.push(json!({"id":"r4","author":"owner","conversationId":"group",
        "at":at,"quotedMessageId":"q4","text":"Conflicting answer"}));
    let provider = axum::Router::new().route(
        "/wework/connections/v1/rpc",
        axum::routing::post(move || async move {
            axum::Json(json!({"ok":true,"result":{"items":items,"hasMore":false}}))
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap() });
    let review = handler
        .automation_store
        .create(crate::runtime_work::automations::memory_review(7, "mac").unwrap())
        .unwrap();
    let (_, run) = handler
        .automation_store
        .due(review.next_run_at.unwrap())
        .unwrap()
        .pop()
        .unwrap();
    let preflight = || {
        handler.preflight_training_source(
            &store,
            7,
            &run.id,
            run.scheduled_for.timestamp_millis(),
            &binding,
        )
    };
    let token = preflight().await.unwrap().unwrap();
    let page = handler
        .cached_training_page(&run.id, &source, &token)
        .await
        .unwrap();
    assert_eq!(page["messages"].as_array().unwrap().len(), 11);
    let report = || {
        handler
            .stand_in_proposal_on_role_device(&store, 7, Some("default"), false, true)
            .unwrap()
    };
    assert_eq!(report()["independentCases"], 3);
    assert_eq!(report()["iterations"], 0);
    assert_eq!(
        store.memory_review_progress(7, &source).unwrap()["completedThrough"],
        0
    );
    handler
        .save_quoted_owner_demonstrations(&store, 7, &binding, &source, &page)
        .unwrap();
    assert_eq!(
        store
            .stand_in_training_cases(7, "mac", "default")
            .unwrap()
            .len(),
        3
    );
    // Reconcile the finished command through the coordinator. The unread source
    // must stay pending even as the verified cases trigger a background evaluation.
    insert_receipt(&handler, &run, CommandState::Settled);
    let context = RuntimeWorkRpcHandler::arrangement_context(7, &saved);
    let snapshot = handler
        .coordination_rpc(
            "runtime.coordination.snapshot",
            json!({"contextId":context["id"],"revision":context["revision"]}),
        )
        .await
        .unwrap();
    assert_eq!(snapshot["skip"], true);
    assert_eq!(
        handler.automation_store.get_run(&run.id).unwrap().status,
        AutomationRunStatus::NeedsAttention
    );
    assert_eq!(preflight().await.unwrap_err().code, "permission_denied");
    let gate = handler.task_send_gate_for_canonical_id(&format!("ghost-evaluation:{}", run.id));
    let _evaluation = tokio::time::timeout(Duration::from_secs(10), gate.lock())
        .await
        .expect("The scheduled Ghost evaluation did not finish");
    assert!(handler
        .automation_store
        .pending_memory_evaluation(7, &run.id)
        .unwrap()
        .is_none());
    let persisted = LocalTaskStore::open(handler.task_store_path.as_ref())
        .unwrap()
        .ghost_learning_report(7, "mac", Some("default"))
        .unwrap();
    assert_eq!(persisted["iterations"], 1);
    assert_eq!(persisted["latest"]["status"], "unchanged");
    assert_eq!(
        store.memory_review_progress(7, &source).unwrap()["completedThrough"],
        0
    );
    model.abort();
    server.abort();
}
