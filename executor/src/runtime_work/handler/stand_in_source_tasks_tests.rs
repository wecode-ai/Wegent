//! Owner-channel orchestration and source-boundary regressions.
use super::*;

fn fixture(
    own: Option<bool>,
    self_chat: Option<bool>,
) -> (
    tempfile::TempDir,
    RuntimeWorkRpcHandler,
    StandInMcpIdentity,
    Value,
) {
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.turn_queue_path = Arc::new(root.path().join("turns.json"));
    handler.worktrees = WorktreeManager::new(root.path().join("worktrees.json"));
    handler.turn_scheduler = Arc::new(Mutex::new(RuntimeTurnScheduler::new(
        RuntimeSettings {
            max_concurrent_tasks: 0,
            max_concurrent_stand_in_tasks: 0,
            max_concurrent_agent_tasks: 0,
        },
        VecDeque::new(),
    )));
    handler.command_journal = Arc::new(Mutex::new(Default::default()));
    super::super::tests::native_history_test_support::install_native_model_discovery(
        &mut handler,
        root.path(),
    );
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let source = json!({"providerId":"@third-party/messenger/messages","profile":"owner","kind":"direct","id":"self","name":"Same display name","policy":{"automatic":true,"immediate":true,"askBeforeAct":true}});
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["primary"] =
        json!({"enabled":true,"prompt":"","preferences":"","connections":[source]});
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let mut message = json!({"id":"request","at":"2026-11-15T00:00:00Z","text":"Open a new task and fix the defect"});
    if let Some(value) = own {
        message["isOwn"] = json!(value);
    }
    if let Some(value) = self_chat {
        message["isSelfConversation"] = json!(value);
    }
    let work = store
        .ingest_stand_in_message(7, "@primary", &source, &message, None)
        .unwrap();
    let id = work["id"].as_str().unwrap();
    let bindings: Vec<_> = store
        .stand_in_messages(7, id)
        .unwrap()
        .iter()
        .map(|message| json!({"recordId":message["recordId"],"source":message["source"]}))
        .collect();
    let origin = json!({"type":"connection_work","initiatedBy":"stand_in","userId":7,"deviceId":"mac","standInId":"@primary","workId":id,"askBeforeAct":true});
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: id.into(),
        runtime: "codex".into(),
        thread_id: Some("source-thread".into()),
        workspace_path: root.path().to_str().unwrap().into(),
        runtime_handle: json!({"origin":origin,"executionRequest":{"user_id":7,"origin":origin,"standInSourceBindings":bindings,"project_workspace_path":root.path().to_str().unwrap()}}),
        ..Default::default()
    });
    let identity = crate::task_runtime::mcp::stand_in_identity(
        &serde_json::from_value(json!({"task_id":id,"origin":origin})).unwrap(),
    )
    .unwrap();
    let message_id = store.stand_in_messages(7, id).unwrap()[0]["recordId"].clone();
    let args = json!({"messageId":message_id,"requestId":"fix-once","title":"Fix the defect","message":"Fix the defect and verify the result in this worker."});
    (root, handler, identity, args)
}

async fn admit_host_manual_source_grant(
    handler: &RuntimeWorkRpcHandler,
    identity: &StandInMcpIdentity,
) {
    let result = handler
        .run_connection_stand_in_work(json!({
            "userId":identity.user,"workId":identity.work,"confirmThisRun":true
        }))
        .await
        .unwrap();
    assert_eq!(result["accepted"], true);
    let turn = {
        let mut scheduler = handler.turn_scheduler.lock().unwrap();
        let position = scheduler
            .queued_turns
            .iter()
            .position(|turn| turn.local_task_id == identity.task_id)
            .unwrap();
        scheduler.queued_turns.remove(position).unwrap()
    };
    assert_eq!(turn.request.extra["standInManualConfirmation"], true);
    // Use the production admission snapshot, including its transient-metadata filtering.
    handler
        .persist_turn_queue(VecDeque::new(), None, std::slice::from_ref(&turn))
        .await
        .unwrap();
    let link = handler.local_task_link(&identity.task_id).unwrap();
    let saved = &link.runtime_handle["executionRequest"];
    assert!(saved.get("standInManualConfirmation").is_none());
    assert_eq!(saved["origin"]["manual"], true);
    assert_eq!(
        saved["standInSourceBindings"],
        turn.request.extra["standInSourceBindings"]
    );
}

#[tokio::test]
async fn source_task_rejects_other_people_own_messages_to_others_and_unknown_identity() {
    for (own, self_chat) in [
        (Some(false), Some(false)),
        (Some(true), Some(false)),
        (Some(false), Some(true)),
        (Some(true), None),
        (None, Some(true)),
        (None, None),
    ] {
        let (_root, handler, identity, args) = fixture(own, self_chat);
        assert_eq!(
            handler
                .stand_in_task_operation(identity, "create_task", args)
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(handler.local_task_links(true).len(), 1);
    }
}

#[test]
fn source_task_starts_once_retains_review_and_delivers_to_its_source_without_personal_access() {
    let _lock = crate::test_env::lock();
    let (root, handler, identity, args) = fixture(Some(true), Some(true));
    let _workspace = super::super::tests::ScalarEnv::set(
        "WEGENT_STANDALONE_WORKSPACE_ROOT",
        root.path().to_str().unwrap(),
    );
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let result = handler
                .stand_in_task_operation(identity.clone(), "create_task", args.clone())
                .await
                .unwrap();
            assert_eq!(result["accepted"], true);
            let id = result["taskId"].as_str().unwrap();
            assert_ne!(id, identity.task_id);
            let mut child = handler.local_task_link(id).unwrap();
            let mut request: ExecutionRequest =
                serde_json::from_value(child.runtime_handle["executionRequest"].clone())
                    .unwrap();
            assert!(crate::runtime_work::stand_in_requires_confirmation(
                &request
            ));
            assert!(crate::workbench_control::restricted_request(&request));
            // start_turn_worker binds the native local address immediately before launch.
            request.extra.insert("runtimeLocalTaskId".into(), json!(id));
            let worker = crate::task_runtime::mcp::stand_in_identity(&request).unwrap();
            assert_eq!(worker.task_id, id);
            assert_eq!(worker.role.as_deref(), Some("@primary"));
            assert_eq!(child.runtime_handle["origin"]["standInId"], "@primary");
            assert_eq!(
                child.runtime_handle["executionRequest"]["standInDelegation"]["sourceTaskId"],
                identity.task_id
            );
            assert_eq!(
                child.runtime_handle["executionRequest"]["standInDelegation"]["readSources"],
                json!([])
            );
            let reads = handler.store.full_task_read_count();
            handler.source_task_parent(&child).unwrap();
            assert!(handler.delegated_read_sources(&worker).unwrap().is_empty());
            assert_eq!(handler.store.full_task_read_count(), reads);
            let page = handler
                .read_stand_in_conversations(&worker, "list_tasks", &json!({}))
                .await
                .unwrap();
            assert_eq!(page["items"].as_array().unwrap().len(), 1);
            assert_eq!(page["items"][0]["taskId"], id);
            let page = handler
                .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
                .await
                .unwrap();
            assert!(page["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["taskId"] == id));
            assert_eq!(
                handler
                    .stand_in_task_operation(identity.clone(), "create_task", args.clone())
                    .await
                    .unwrap()["alreadyExists"],
                true
            );
            assert_eq!(handler.local_task_links(true).len(), 2);
            // A completed child returns to the exact source task and immutable request.
            handler.turn_scheduler.lock().unwrap().queued_turns.clear();
            child.status = "done".into();
            child.completed_at = Some(123);
            let delivery = handler.stand_in_result_delivery(&child).unwrap();
            assert_eq!(delivery["taskId"], identity.task_id);
            assert_eq!(delivery["automaticStandIn"], true);
            assert!(delivery["message"]
                .as_str()
                .unwrap()
                .contains(args["messageId"].as_str().unwrap()));
            child.runtime_handle["standInResultReceipt"] = delivery["commandId"].clone();
            assert!(handler.stand_in_result_delivery(&child).is_none());
            handler.store.update_task(id, |link| {
                link.thread_id = Some("worker-thread".into());
                link.status = "done".into();
            });
            handler.upsert_local_task(RuntimeTaskLink {
                local_task_id: "primary".into(), runtime: "codex".into(),
                runtime_handle: json!({"origin":{"type":"stand_in_identity","userId":7,"deviceId":"mac"},"executionRequest":{"user_id":7}}),
                ..Default::default()
            });
            let primary = StandInMcpIdentity { task_id:"primary".into(), role:None, work:None, ..identity.clone() };
            let continued = handler.stand_in_task_operation(primary,"continue_task",json!({"taskId":id,"requestId":"followup","message":"Continue the same repair"})).await.unwrap();
            assert_eq!(continued["accepted"],true);
            {
                let queue = handler.turn_scheduler.lock().unwrap();
                let continued = queue.queued_turns.iter().find(|turn| turn.local_task_id == id).unwrap();
                assert_eq!(continued.request.extra["standInDelegation"]["sourceTaskId"],identity.task_id);
                assert_eq!(continued.request.extra["standInDelegation"]["sourceMessageId"],args["messageId"]);
            }
            let mut invalid = args.clone();
            invalid["readSources"] = json!([]);
            assert!(handler
                .stand_in_task_operation(identity.clone(), "create_task", invalid)
                .await
                .is_err());
            let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
            let mut settings = store.personal_stand_in(7, "mac").unwrap();
            settings["primary"]["connections"] = json!([]);
            store.save_personal_stand_in(7, "mac", settings).unwrap();
            assert!(handler.source_task_parent(&child).is_err());
            assert!(handler
                .stand_in_task_operation(identity, "create_task", args)
                .await
                .is_err());
        });
}

#[tokio::test]
async fn confirmation_required_source_task_obeys_live_policy_without_host_manual_authorization() {
    for disable_role in [false, true] {
        let (_root, handler, identity, args) = fixture(Some(true), Some(true));
        assert!(identity.ask_before_act);
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        if disable_role {
            settings["primary"]["enabled"] = json!(false);
        } else {
            settings["primary"]["connections"][0]["policy"]["automatic"] = json!(false);
        }
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        assert_eq!(
            handler
                .stand_in_task_operation(identity.clone(), "create_task", args.clone())
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(handler.local_task_links(true).len(), 1);

        // Only the host's recorded manual start permits work with automation disabled.
        admit_host_manual_source_grant(&handler, &identity).await;
        let (config, _) = handler
            .source_task_context(&identity, args["messageId"].as_str().unwrap())
            .unwrap();
        assert_eq!(config["handlingPolicy"]["askBeforeAct"], true);

        let source = store
            .stand_in_messages(7, identity.work.as_deref().unwrap())
            .unwrap()[0]["source"]
            .clone();
        store.ingest_stand_in_message(7, "@primary", &source,
            &json!({"id":"later-request","text":"Start another task","isOwn":true,"isSelfConversation":true}), identity.work.as_deref()).unwrap();
        let later = store
            .stand_in_messages(7, identity.work.as_deref().unwrap())
            .unwrap()
            .into_iter()
            .find(|record| record["recordId"] != args["messageId"])
            .unwrap();
        let mut unbound = args.clone();
        unbound["messageId"] = later["recordId"].clone();
        assert_eq!(
            handler
                .stand_in_task_operation(identity, "create_task", unbound)
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(handler.local_task_links(true).len(), 1);
    }
}

#[test]
fn manually_authorized_source_task_and_result_pass_native_queue_admission_with_automation_disabled()
{
    let _lock = crate::test_env::lock();
    for disable_role in [false, true] {
        let (root, handler, identity, args) = fixture(Some(true), Some(true));
        let _workspace = super::super::tests::ScalarEnv::set(
            "WEGENT_STANDALONE_WORKSPACE_ROOT",
            root.path().to_str().unwrap(),
        );
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        if disable_role {
            settings["primary"]["enabled"] = json!(false);
        } else {
            settings["primary"]["connections"][0]["policy"]["automatic"] = json!(false);
        }
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                admit_host_manual_source_grant(&handler, &identity).await;
                let result = handler
                    .stand_in_task_operation(identity.clone(), "create_task", args)
                    .await
                    .unwrap();
                assert_eq!(result["accepted"], true);
                let id = result["taskId"].as_str().unwrap();
                let mut turn = {
                    let scheduler = handler.turn_scheduler.lock().unwrap();
                    scheduler
                        .queued_turns
                        .iter()
                        .find(|turn| turn.local_task_id == id)
                        .unwrap()
                        .clone()
                };
                handler.validate_automatic_turn(&turn).await.unwrap();
                handler
                    .refresh_stand_in_confirmation(id, &turn.runtime, &mut turn.request)
                    .unwrap();
                assert!(crate::runtime_work::stand_in_requires_confirmation(
                    &turn.request
                ));
                handler.turn_scheduler.lock().unwrap().queued_turns.clear();
                let mut child = handler.local_task_link(id).unwrap();
                child.status = "done".into();
                child.completed_at = Some(123);
                let delivery = handler.stand_in_result_delivery(&child).unwrap();
                assert_eq!(delivery["manualStandInConfirmation"], true);
                let mut request: ExecutionRequest =
                    serde_json::from_value(delivery["executionRequest"].clone()).unwrap();
                apply_runtime_payload_metadata(&mut request, &delivery);
                request.extra.insert(
                    "standInAutomaticVersion".into(),
                    turn.request.extra["standInAutomaticVersion"].clone(),
                );
                turn.local_task_id = identity.task_id.clone();
                turn.request = request;
                handler.validate_automatic_turn(&turn).await.unwrap();
                handler
                    .refresh_stand_in_confirmation(
                        &identity.task_id,
                        &turn.runtime,
                        &mut turn.request,
                    )
                    .unwrap();
                assert!(crate::runtime_work::stand_in_requires_confirmation(
                    &turn.request
                ));
                // Revoking the host's exact message grant also revokes queued workers and results.
                handler.store.update_task(&identity.task_id, |link| {
                    link.runtime_handle["executionRequest"]["standInSourceBindings"] = json!([]);
                });
                assert!(handler.source_task_parent(&child).is_err());
                assert!(handler.validate_automatic_turn(&turn).await.is_err());
            });
    }
}
