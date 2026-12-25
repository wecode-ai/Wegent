use super::*;

fn append_hidden_old_message(database: &Path, work_id: &str) -> Value {
    let message = json!({
        "id":"hidden-old-message",
        "recordId":"hidden-old-record",
        "userId":7,
        "roleId":"default",
        "text":"hidden old-account content",
        "at":"2026-01-03T00:00:00Z",
        "workId":work_id,
        "source":{
            "providerId":crate::task_runtime::personal_stand_in::DINGTALK_PROVIDER,
            "profile":"current",
            "accountId":"account-old",
            "kind":"direct",
            "id":"old-peer",
            "delegated":true
        }
    });
    let connection = rusqlite::Connection::open(database).unwrap();
    connection
        .execute(
            "INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at)
             VALUES (?1,'stand_in_message',?2,?3,?3)",
            rusqlite::params!["hidden-old-message", message.to_string(), "9999-12-31"],
        )
        .unwrap();
    message
}

pub(super) fn fixture(root: &Path) -> (RuntimeWorkRpcHandler, LocalTaskStore, Value) {
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.task_store_path = Arc::new(root.join("tasks.sqlite"));
    handler.store = RuntimeWorkStore::new(root.join("runtime.json"));
    handler.turn_queue_path = Arc::new(root.join("turn-queue.json"));
    handler.command_journal = Arc::new(Mutex::new(Default::default()));
    handler.turn_scheduler = Arc::new(Mutex::new(RuntimeTurnScheduler::new(
        RuntimeSettings::default(),
        VecDeque::new(),
    )));
    handler.active_goal_turns = Arc::new(Mutex::new(Default::default()));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["roles"] = json!([crate::test_env::stand_in_role("mac")]);
    settings["primary"] = json!({"enabled":true,"prompt":"","preferences":""});
    settings["roles"][0]["enabled"] = json!(true);
    settings["roles"][0]["connections"] = json!([{ "providerId":"@wegent/dsh-connection-dingtalk/dingtalk", "id":"group", "profile":"default", "kind":"group", "name":"Group", "policy":{"automatic":true,"askBeforeAct":true,"immediate":false} }]);
    let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    (handler, store, settings)
}

pub(super) fn connection_event() -> Value {
    json!({"roleScoped":true,"kind":"connection","source":{"providerId":"@wegent/dsh-connection-dingtalk/dingtalk","id":"group","profile":"default","kind":"group"},"message":{"id":"event","text":"Source message","at":chrono::Utc::now().to_rfc3339()},"roleIds":["default"]})
}

#[tokio::test]
async fn followup_rejects_source_bindings_for_hidden_work_messages() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, settings) = fixture(root.path());
    let role = &settings["roles"][0];
    let source = role["connections"][0].clone();
    let work = store
        .ingest_stand_in_message(
            7,
            "default",
            &source,
            &json!({"id":"visible","text":"current message","at":"2026-01-02T00:00:00Z"}),
            None,
        )
        .unwrap();
    let work_id = work["id"].as_str().unwrap();
    let hidden = append_hidden_old_message(handler.task_store_path.as_ref(), work_id);
    let actor = RuntimeTaskLink {
        local_task_id: work_id.into(),
        runtime: "codex".into(),
        title: "work".into(),
        runtime_handle: json!({
            "origin":{"type":"connection_work","userId":7,"deviceId":"mac","standInId":"default","workId":work_id},
            "executionRequest":{"user_id":7}
        }),
        ..Default::default()
    };
    let mut hidden_binding = actor.clone();
    hidden_binding.runtime_handle["executionRequest"]["standInSourceBindings"] =
        json!([{"recordId":hidden["recordId"]}]);
    let error = handler
        .validate_followup_role(&store, 7, role, &hidden_binding)
        .await
        .unwrap_err();
    assert_eq!(error.code, "permission_denied");

    let visible = store.stand_in_messages(7, work_id).unwrap()[0].clone();
    let mut visible_binding = actor;
    visible_binding.runtime_handle["executionRequest"]["standInSourceBindings"] =
        json!([{"recordId":visible["recordId"]}]);
    handler
        .validate_followup_role(&store, 7, role, &visible_binding)
        .await
        .unwrap();
}

#[tokio::test]
async fn followup_rejects_source_tasks_created_from_hidden_work_messages() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, settings) = fixture(root.path());
    let source = settings["roles"][0]["connections"][0].clone();
    let mut settings = settings;
    settings["primary"] = json!({
        "enabled":true,"prompt":"","preferences":"","connections":[source.clone()]
    });
    let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let work = store
        .ingest_stand_in_message(
            7,
            "@primary",
            &source,
            &json!({
                "id":"visible-owner-request",
                "text":"Fix the current account request",
                "at":"2026-01-02T00:00:00Z",
                "isOwn":true,
                "isSelfConversation":true
            }),
            None,
        )
        .unwrap();
    let work_id = work["id"].as_str().unwrap();
    let visible = store.stand_in_messages(7, work_id).unwrap().remove(0);
    let hidden = append_hidden_old_message(handler.task_store_path.as_ref(), work_id);
    let origin = json!({
        "type":"connection_work",
        "initiatedBy":"stand_in",
        "userId":7,
        "deviceId":"mac",
        "standInId":"@primary",
        "workId":work_id
    });
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: work_id.into(),
        runtime: "codex".into(),
        runtime_handle: json!({
            "origin":origin,
            "executionRequest":{
                "user_id":7,
                "origin":origin,
                "standInSourceBindings":[{"recordId":visible["recordId"],"source":visible["source"]}]
            }
        }),
        ..Default::default()
    });
    let mut child = RuntimeTaskLink {
        local_task_id: "source-task".into(),
        runtime: "codex".into(),
        runtime_handle: json!({
            "origin":{
                "type":"stand_in_task",
                "initiatedBy":"stand_in",
                "userId":7,
                "deviceId":"mac",
                "standInId":"@primary",
                "sourceTaskId":work_id
            },
            "executionRequest":{
                "user_id":7,
                "standInDelegation":{
                    "userId":7,
                    "sourceTaskId":work_id,
                    "sourceMessageId":hidden["recordId"],
                    "readSources":[]
                }
            }
        }),
        ..Default::default()
    };
    let role = json!({"id":"@primary"});
    assert!(handler
        .validate_followup_role(&store, 7, &role, &child)
        .await
        .is_err());

    child.runtime_handle["executionRequest"]["standInDelegation"]["sourceMessageId"] =
        visible["recordId"].clone();
    handler.upsert_local_task(child.clone());
    assert!(handler
        .validate_followup_role(&store, 7, &role, &child)
        .await
        .is_ok());
    assert_eq!(settings["primary"]["enabled"], true);
}

#[tokio::test]
async fn cloud_issue_failures_leave_unrelated_connection_events_routable() {
    use axum::{extract::Path, http::StatusCode, routing::get, Router};

    let root = tempfile::tempdir().unwrap();
    let (mut handler, store, mut settings) = fixture(root.path());
    let release_issue = Arc::new(tokio::sync::Notify::new());
    let issue_gate = release_issue.clone();
    let router = Router::new().route(
        "/api/v1/loop-items/{id}",
        get(move |Path(id): Path<String>| {
            let issue_gate = issue_gate.clone();
            async move {
                if id == "missing" {
                    issue_gate.notified().await;
                    StatusCode::NOT_FOUND
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url,
        auth_token: "test-session".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    })));
    handler.verify_local_stand_in_owner(7).unwrap();
    settings["roles"][0]["collaboration"] = json!({"enabled":true,"allProjects":false,"projects":[{"id":"project","store":"cloud"}],"excludedProjects":[],"tags":[],"policy":{"automatic":true,"askBeforeAct":true}});
    store.save_personal_stand_in(7, "mac", settings).unwrap();

    let mut issue_events = Vec::new();
    for issue in ["missing", "unavailable"] {
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: issue.into(),
            status: "done".into(),
            runtime_handle: json!({"origin":{"type":"issue_dispatch","userId":7,"standInId":"default","cloudProjectId":"project","projectStore":"cloud","loopItemId":issue}}),
            ..Default::default()
        });
        issue_events.push(
            store
                .enqueue_stand_in_event(
                    7,
                    json!(issue),
                    json!({"kind":"work_state","taskId":issue,"roleIds":["default"]}),
                )
                .unwrap(),
        );
    }
    for round in [1, 2] {
        let mut incoming = connection_event();
        incoming["message"]["id"] = json!(format!("connection-{round}"));
        let healthy = store
            .enqueue_stand_in_event(7, json!(round), incoming)
            .unwrap();
        let snapshot = handler
            .coordination_snapshot_for_test(&store, 7)
            .await
            .unwrap();
        assert!(snapshot["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["id"] == healthy["id"]));
        assert!(snapshot["events"]
            .as_array()
            .unwrap()
            .iter()
            .all(|event| event["kind"] == "connection"));
        if round == 1 {
            assert_eq!(
                store
                    .stand_in_event(7, issue_events[0]["id"].as_str().unwrap())
                    .unwrap()["status"],
                "pending",
                "The source is routable before the slow Issue read returns"
            );
            release_issue.notify_one();
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    handler
                        .coordination_snapshot_for_test(&store, 7)
                        .await
                        .unwrap();
                    if store
                        .stand_in_event(7, issue_events[0]["id"].as_str().unwrap())
                        .unwrap()["status"]
                        == "cancelled"
                    {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }
        assert_eq!(
            store.stand_in_processing_state(7).unwrap()["error"],
            Value::Null
        );
    }
    for (event, status) in issue_events.iter().zip(["cancelled", "pending"]) {
        assert_eq!(
            store
                .stand_in_event(7, event["id"].as_str().unwrap())
                .unwrap()["status"],
            status
        );
    }
    assert_eq!(
        handler.verify_local_stand_in_owner(8).unwrap_err().code,
        "permission_denied"
    );
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .authenticated_user_id = Some(8);
    assert!(handler.verify_local_stand_in_owner(7).is_err());
    server.abort();
}

#[tokio::test]
async fn conversation_turns_do_not_depend_on_automatic_followup_policy_or_assignment() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    let project = store
        .create_project(serde_json::from_value(json!({"name":"Manual work"})).unwrap())
        .unwrap();
    let issue = store
        .create_task(
            &project.id,
            serde_json::from_value(json!({"title":"Review","assignee_user_id":7})).unwrap(),
        )
        .unwrap();
    let history = issue.metadata["assignment_history"].as_array().unwrap();
    assert!(!history.is_empty());
    settings["roles"][0]["collaboration"] = json!({"enabled":true,"allProjects":false,"projects":[{"id":project.id,"store":"local"}],"excludedProjects":[],"tags":[],"policy":{"automatic":false,"askBeforeAct":false}});
    let role = &settings["roles"][0];
    let mut link = RuntimeTaskLink {
        runtime_handle: json!({"origin":{"type":"issue_dispatch","trigger":"manual","userId":7,"standInId":"default","cloudProjectId":project.id,"projectStore":"local","loopItemId":issue.id,"humanAssignmentId":format!("{}-{}",issue.id,history.len())}}),
        ..Default::default()
    };
    let automatic = handler
        .validate_followup_role(&store, 7, role, &link)
        .await
        .unwrap_err();
    assert_eq!(automatic.message, "Automatic project handling is disabled");
    handler
        .read_stand_in_issue(&store, 7, &link.runtime_handle["origin"])
        .await
        .unwrap();
    link.runtime_handle["origin"]["humanAssignmentId"] = json!("superseded");
    handler
        .read_stand_in_issue(&store, 7, &link.runtime_handle["origin"])
        .await
        .unwrap();
    let mut automatic_role = role.clone();
    automatic_role["collaboration"]["policy"]["automatic"] = json!(true);
    assert_eq!(
        handler
            .validate_followup_role(&store, 7, &automatic_role, &link)
            .await
            .unwrap_err()
            .code,
        "invalid_assignment"
    );
}

#[tokio::test]
async fn a_waiting_assessment_retires_only_after_the_original_question_is_resolved() {
    use super::super::command_journal::{CommandState, RuntimeCommand};
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    let event = store
        .enqueue_stand_in_event(7, json!("waiting-batch"), connection_event())
        .unwrap();
    store
        .save_stand_in_processing_state(7, &json!({"batchId":"batch"}))
        .unwrap();
    let mut action = store
        .queue_stand_in_action(
            7,
            "mac",
            "batch",
            "create_work",
            json!({"eventIds":[event["id"]]}),
        )
        .unwrap();
    action["kind"] = json!("assess");
    action["status"] = json!("sending");
    store.save_stand_in_action(7, &action).unwrap();
    let mut request = ExecutionRequest::default();
    request.extra.insert("user_id".into(), json!(7));
    let command = RuntimeCommand {
        pending_terminal: None,
        id: action["id"].as_str().unwrap().into(),
        fingerprint: "original-assessment".into(),
        state: CommandState::AwaitingUser,
        accepted_at: 1,
        turn: SpawnTurnRequest::new(task_id(7), "codex".into(), request),
        owner_resolution: None,
        resource_event_keys: Vec::new(),
        native: None,
        guidance_turn_id: None,
    };
    handler
        .command_journal
        .lock()
        .unwrap()
        .insert(command.key(), command);
    let mut link = RuntimeTaskLink {
        local_task_id: task_id(7),
        status: "active".into(),
        interaction_status: Some("waitingForUserInput".into()),
        ..Default::default()
    };
    handler.upsert_local_task(link.clone());
    let wake = json!({"contextId":"personal:7"});
    assert_eq!(
        handler
            .coordination_rpc("runtime.coordination.wake", wake.clone())
            .await
            .unwrap_err()
            .code,
        "work_awaiting_user"
    );
    assert_eq!(store.stand_in_actions(7).unwrap()[0]["status"], "sending");
    // Native completion of an explicit answer clears the original interaction.
    link.interaction_status = None;
    link.status = "done".into();
    handler.upsert_local_task(link);
    handler
        .coordination_rpc("runtime.coordination.wake", wake)
        .await
        .unwrap();
    assert_eq!(store.stand_in_actions(7).unwrap()[0]["status"], "cancelled");
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert_eq!(snapshot["events"][0]["id"], event["id"]);
    let journal = handler.command_journal.lock().unwrap();
    assert_eq!(journal.len(), 1);
    assert_eq!(
        journal.values().next().unwrap().state,
        CommandState::AwaitingUser
    );
}

#[test]
fn unavailable_work_history_does_not_remove_authorized_inventory_or_consume_intake() {
    let _lock = crate::test_env::lock();
    let environment = tempfile::tempdir().unwrap();
    let _env: Vec<_> = [
        "HOME",
        "CODEX_HOME",
        "WEGENT_CODEX_HOME",
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_WORKBENCH_HOME",
        "WEGENT_CAPABILITIES_HOME",
    ]
    .into_iter()
    .map(|key| {
        let directory = environment.path().join(key);
        fs::create_dir_all(&directory).unwrap();
        super::super::tests::ScalarEnv::set(key, directory.to_str().unwrap())
    })
    .collect();
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    settings["primary"]["enabled"] = json!(true);
    settings["primary"]["model"] = json!({"runtime":"codex"});
    let source_event = connection_event();
    let work = store
        .ingest_stand_in_message(
            7,
            "default",
            &source_event["source"],
            &source_event["message"],
            None,
        )
        .unwrap();
    let work_id = work["id"].as_str().unwrap();
    let link = RuntimeTaskLink {
        local_task_id: work_id.to_owned(),
        status: "active".into(),
        thread_id: Some("00000000-0000-0000-0000-000000000001".into()),
        runtime_handle: json!({"origin":{"type":"connection_work","initiatedBy":"stand_in","userId":7,"standInId":"default"}}),
        ..Default::default()
    };
    handler.upsert_local_task(link.clone());
    handler
        .validate_followup_role(&store, 7, &settings["roles"][0], &link)
        .await
        .unwrap();
    let event = store
        .enqueue_stand_in_event(7, json!(["test"]), connection_event())
        .unwrap();
    assert!(handler
        .transcript(json!({"taskId":work_id,"limit":3}))
        .await
        .is_err());
    let inventory=handler.coordination_works(&store,7,&settings).await.unwrap();
    assert_eq!(inventory.len(),1);
    assert_eq!(inventory[0]["taskId"],work_id);
    assert!(inventory[0].get("transcript").is_none());
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert_eq!(snapshot["events"][0]["id"], event["id"]);
    assert!(handler.local_task_link(&task_id(7)).is_none());
    assert_eq!(store.stand_in_events(7).unwrap(), vec![event]);
    });
}

#[tokio::test]
async fn empty_intake_and_future_events_do_not_prepare_or_start_a_model() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    let empty = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert_eq!(empty["events"], json!([]));
    // An unchanged snapshot must finish while a conversation owns the writer slot.
    let mut writer = rusqlite::Connection::open(store.path()).unwrap();
    let binding = writer
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap();
    assert_eq!(
        handler
            .coordination_snapshot_for_test(&store, 7)
            .await
            .unwrap(),
        empty
    );
    binding.rollback().unwrap();
    let mut event = connection_event();
    event["notBefore"] = json!("2099-01-01T00:00:00Z");
    let event = store
        .enqueue_stand_in_event(7, json!("future"), event)
        .unwrap();
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    let error=handler.coordination_rpc("runtime.coordination.commit",json!({"contextId":"personal:7","snapshotId":snapshot["id"],"actions":[{"kind":"assess","eventIds":[event["id"]]}],"assessmentInstructions":"Assess this batch","nextWakeAt":null})).await.unwrap_err();
    assert_eq!(error.code, "not_due");
    assert!(handler.local_task_links(true).is_empty());
    assert!(store.stand_in_actions(7).unwrap().is_empty());
    assert_eq!(store.stand_in_events(7).unwrap()[0]["status"], "pending");
}

#[tokio::test]
async fn commands_recover_after_restart_and_deferred_events_wait_until_due() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, settings) = fixture(root.path());
    let event = store
        .enqueue_stand_in_event(7, json!(["test"]), connection_event())
        .unwrap();
    store
        .save_stand_in_processing_state(7, &json!({"batchId":"batch"}))
        .unwrap();
    store
        .queue_stand_in_action(
            7,
            "mac",
            "batch",
            "defer_events",
            json!({"eventIds":[event["id"]],"at":"2099-01-01T00:00:00Z","reason":"Wait"}),
        )
        .unwrap();
    handler
        .execute_coordinator_actions(&store, 7, &settings)
        .await
        .unwrap();
    assert!(!due(
        &store.stand_in_events(7).unwrap()[0],
        chrono::Utc::now()
    ));
    assert_eq!(store.stand_in_actions(7).unwrap()[0]["status"], "succeeded");
    store
        .queue_stand_in_action(
            7,
            "mac",
            "batch",
            "ignore_events",
            json!({"eventIds":[event["id"]],"reason":"Irrelevant"}),
        )
        .unwrap();
    drop(store);
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    handler
        .execute_coordinator_actions(&store, 7, &settings)
        .await
        .unwrap();
    handler
        .execute_coordinator_actions(&store, 7, &settings)
        .await
        .unwrap();
    assert_eq!(store.stand_in_events(7).unwrap()[0]["status"], "handled");
    assert_eq!(store.stand_in_actions(7).unwrap().len(), 2);
    assert!(handler.local_task_links(true).is_empty());
}

#[tokio::test]
async fn waiting_work_never_accepts_an_automatic_reply_and_foreign_tasks_are_rejected() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, settings) = fixture(root.path());
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id:"work".into(),status:"active".into(),interaction_status:Some("waitingForUserInput".into()),
        runtime_handle:json!({"origin":{"initiatedBy":"stand_in","userId":7,"standInId":"default"}}),..Default::default()
    });
    let action = json!({"id":"followup","kind":"continue_work","arguments":{"taskId":"work","eventIds":[],"message":"Progress?"}});
    assert!(handler
        .execute_coordinator_action(&store, 7, &settings, &action)
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        handler
            .execute_coordinator_action(&store, 8, &settings, &action)
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert!(handler
        .store
        .list_task_summaries(false)
        .iter()
        .all(|link| link
            .runtime_handle
            .get("userMessagePresentations")
            .is_none()));
}

#[test]
fn routine_work_does_not_wake_coordination_even_when_it_completes_before_observation() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    let mut state = store.stand_in_processing_state(7).unwrap();
    let since = state["observedSince"]
        .as_i64()
        .expect("configuration establishes the observation boundary");
    for (id, status, turn_status) in [
        ("fast-completion", "done", Some("completed")),
        ("status-only-completion", "done", None),
        ("routine-progress", "running", Some("inProgress")),
    ] {
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: id.into(), status: status.into(), turn_status: turn_status.map(str::to_owned),
            created_at: since + 1, updated_at: since + 2,
            completed_at: (status == "done").then_some(since + 2),
            runtime_handle: json!({"origin":{"initiatedBy":"stand_in","userId":7,"standInId":"default"}}),
            ..Default::default()
        });
    }
    assert!(!handler.has_stand_in_work_change(7, &state));
    handler
        .observe_stand_in_work(&store, 7, &mut state)
        .unwrap();
    assert!(store.stand_in_events(7).unwrap().is_empty());
}

#[test]
fn only_new_failures_and_followup_states_wake_coordination_once() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    let mut state = store.stand_in_processing_state(7).unwrap();
    let since = state["observedSince"].as_i64().unwrap();
    for (id, status, turn_status, interaction, updated_at) in [
        ("historical", "failed", None, None, since - 1),
        ("task-failed", "failed", None, None, since + 1),
        ("turn-failed", "active", Some("failed"), None, since + 1),
        ("cancelled", "cancelled", None, None, since + 1),
        (
            "waiting",
            "done",
            Some("completed"),
            Some("waitingForUserInput"),
            since + 1,
        ),
    ] {
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: id.into(), status: status.into(), turn_status: turn_status.map(str::to_owned),
            interaction_status: interaction.map(str::to_owned), created_at: since - 2, updated_at,
            runtime_handle: json!({"origin":{"initiatedBy":"stand_in","userId":7,"standInId":"default"}}),
            ..Default::default()
        });
    }
    assert!(handler.has_stand_in_work_change(7, &state));
    handler
        .observe_stand_in_work(&store, 7, &mut state)
        .unwrap();
    assert!(!handler.has_stand_in_work_change(7, &state));
    handler
        .observe_stand_in_work(&store, 7, &mut state)
        .unwrap();
    let events = store.stand_in_events(7).unwrap();
    let mut task_ids: Vec<_> = events
        .iter()
        .map(|event| event["taskId"].as_str().unwrap())
        .collect();
    task_ids.sort_unstable();
    assert_eq!(
        task_ids,
        ["cancelled", "task-failed", "turn-failed", "waiting"]
    );

    let mut link = handler.local_task_link("waiting").unwrap();
    link.interaction_status = None;
    link.updated_at = since + 2;
    handler.upsert_local_task(link);
    assert!(!handler.has_stand_in_work_change(7, &state));
    handler
        .observe_stand_in_work(&store, 7, &mut state)
        .unwrap();
    assert_eq!(store.stand_in_events(7).unwrap().len(), events.len());
}

#[tokio::test]
async fn events_waiting_on_a_queued_followup_do_not_launch_another_coordinator() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    handler.upsert_local_task(RuntimeTaskLink {local_task_id:"work".into(),status:"active".into(),interaction_status:Some("waitingForUserInput".into()),runtime_handle:json!({"origin":{"initiatedBy":"stand_in","userId":7,"standInId":"default"}}),..Default::default()});
    let event = store
        .enqueue_stand_in_event(7, json!(["one"]), connection_event())
        .unwrap();
    store
        .save_stand_in_processing_state(
            7,
            &json!({"batchId":"batch","nextCheckAt":"2000-01-01T00:00:00Z"}),
        )
        .unwrap();
    store
        .queue_stand_in_action(
            7,
            "mac",
            "batch",
            "continue_work",
            json!({"taskId":"work","eventIds":[event["id"]],"message":"Progress?"}),
        )
        .unwrap();
    handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert!(handler.local_task_link(&task_id(7)).is_none());
    assert_eq!(store.stand_in_events(7).unwrap()[0]["status"], "pending");
    assert_eq!(store.stand_in_actions(7).unwrap()[0]["status"], "sending");
}

#[test]
fn coordinator_is_persistent_but_absent_from_normal_task_lists() {
    let root = tempfile::tempdir().unwrap();
    let (handler, _, _) = fixture(root.path());
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: task_id(7),
        status: "active".into(),
        runtime_handle: json!({"origin":{"type":"stand_in_coordinator","userId":7}}),
        ..Default::default()
    });
    assert!(handler.local_task_link(&task_id(7)).is_some());
    assert!(handler.collect_cached_links(false, |_| true).0.is_empty());
    let mut link = handler.local_task_link(&task_id(7)).unwrap();
    link.status = "failed".into();
    link.runtime_handle["lastError"] = json!("Model disconnected");
    handler.upsert_local_task(link);
    let status = handler
        .stand_in_processing_status(json!({"userId":7}))
        .unwrap();
    assert_eq!(status["error"]["message"], "Model disconnected");
    assert!(status.get("snapshot").is_none());
}

#[test]
fn feedback_attention_reports_partial_read_failures_and_recovers() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    let follow = store
        .register_issue_comment_subscription(&json!({
            "userId":7,"deviceId":"mac","roleId":"default","taskId":"deleted",
            "scope":"explicit","source":{"kind":"issue","id":"issue","store":"cloud","projectId":"p"},
            "activation":"now","cursor":1,"orphanedAt":1
        }))
        .unwrap();
    let delivery = json!({
        "taskId":"deleted","roleId":"default",
        "event":{"commentId":"comment","body":"feedback","issueId":"issue","projectStore":"cloud","projectId":"p"},
        "reason":"following","priority":2,"aggregate":true,"notBefore":100
    });
    assert!(store
        .commit_issue_comment_page(
            &follow,
            2,
            &[delivery],
            Some(&json!({"throughCursor":2,"throughCreatedAt":"2026-01-01T00:00:00Z"})),
        )
        .unwrap());
    let feedback = store.pending_issue_feedback(7, "mac").unwrap().remove(0);
    let follow = store
        .issue_comment_subscription(follow["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let attention = || {
        handler
            .stand_in_processing_status(json!({"userId":7}))
            .unwrap()["feedbackAttention"]
            .clone()
    };
    let healthy = attention();
    assert_eq!(healthy["issueDeletedByRole"]["default"], 1);
    assert_eq!(healthy["issueRetentionGapsByRole"]["default"], 1);
    assert_eq!(healthy["dingTalkAmbiguousCount"], 0);
    assert!(healthy["errors"].is_null());

    let db = rusqlite::Connection::open(handler.task_store_path.as_ref()).unwrap();
    let write_metadata = |record: &Value, metadata: Option<String>| {
        db.execute(
            "UPDATE loop_items SET metadata=?1 WHERE id=?2",
            rusqlite::params![metadata, record["id"].as_str().unwrap()],
        )
        .unwrap();
    };
    write_metadata(&feedback, None);
    let partial = attention();
    assert_eq!(partial["errors"]["issueDeleted"], "stand_in_settings");
    assert!(partial.get("issueDeletedByRole").is_none());
    assert_eq!(partial["issueRetentionGapsByRole"]["default"], 1);
    assert_eq!(partial["dingTalkAmbiguousCount"], 0);
    write_metadata(&feedback, Some(feedback.to_string()));
    assert_eq!(attention(), healthy);

    write_metadata(&follow, None);
    let partial = attention();
    assert_eq!(partial["errors"]["issueDeleted"], "stand_in_settings");
    assert_eq!(partial["errors"]["issueRetentionGaps"], "stand_in_settings");
    assert!(partial.get("issueDeletedByRole").is_none());
    assert!(partial.get("issueRetentionGapsByRole").is_none());
    assert_eq!(partial["dingTalkDeletedCount"], 0);
    write_metadata(&follow, Some(follow.to_string()));

    let event_path = handler
        .store
        .index_path()
        .with_file_name("conversation-event-subscriptions.sqlite");
    assert!(
        !event_path.try_exists().unwrap(),
        "idle reads created a store"
    );
    let events = rusqlite::Connection::open(event_path).unwrap();
    // Initialize a valid store before simulating an unsupported schema version.
    handler.prepare_connection_event_store();
    assert_eq!(attention(), healthy);
    events.pragma_update(None, "user_version", 2).unwrap();
    let partial = attention();
    assert_eq!(partial["errors"]["dingTalk"], "control_storage_failed");
    assert!(partial.get("dingTalkAmbiguousCount").is_none());
    assert!(partial.get("dingTalkDeletedCount").is_none());
    assert_eq!(partial["issueDeletedByRole"]["default"], 1);
    assert_eq!(partial["issueRetentionGapsByRole"]["default"], 1);
    events.pragma_update(None, "user_version", 1).unwrap();
    assert_eq!(attention(), healthy);
}

#[tokio::test]
async fn disconnected_sources_are_cancelled_before_entering_a_new_snapshot() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    store
        .enqueue_stand_in_event(7, json!(["removed-source"]), connection_event())
        .unwrap();
    settings["roles"][0]["connections"] = json!([]);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert_eq!(store.stand_in_events(7).unwrap()[0]["status"], "cancelled");
    assert!(store.stand_in_processing_state(7).unwrap()["snapshot"].is_null());
    assert!(handler.local_task_links(true).is_empty());
}

#[tokio::test]
async fn settings_save_waits_for_dispatch_and_cancelled_commands_stay_cancelled() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    let event = store
        .enqueue_stand_in_event(7, json!(["test"]), connection_event())
        .unwrap();
    store
        .save_stand_in_processing_state(7, &json!({"batchId":"batch"}))
        .unwrap();
    store
        .queue_stand_in_action(
            7,
            "mac",
            "batch",
            "ignore_events",
            json!({"eventIds":[event["id"]]}),
        )
        .unwrap();
    let gate = handler.task_send_gate("stand-in-processing:7");
    let guard = gate.lock().await;
    settings["roles"][0]["connections"][0]["policy"]["immediate"] = json!(true);
    let save = handler.personal_stand_in_settings(json!({"userId":7,"settings":settings}), true);
    tokio::pin!(save);
    assert!(tokio::time::timeout(Duration::from_millis(10), &mut save)
        .await
        .is_err());
    assert_eq!(store.stand_in_actions(7).unwrap()[0]["status"], "pending");
    drop(guard);
    save.await.unwrap();
    handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert_eq!(store.stand_in_actions(7).unwrap()[0]["status"], "cancelled");
    assert_eq!(store.stand_in_events(7).unwrap()[0]["status"], "pending");
    assert!(handler.local_task_links(true).is_empty());
}

#[tokio::test]
async fn saving_after_failed_processing_clears_old_error_and_keeps_system_owned_interval() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    store
        .enqueue_stand_in_event(7, json!(["test"]), connection_event())
        .unwrap();
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    let event = store.stand_in_events(7).unwrap().remove(0);
    handler.coordination_rpc("runtime.coordination.commit",json!({"contextId":"personal:7","snapshotId":snapshot["id"],"actions":[{"kind":"assess","eventIds":[event["id"]]}],"assessmentInstructions":"Assess this batch","nextWakeAt":null})).await.unwrap();
    assert_eq!(
        store.stand_in_actions(7).unwrap()[0]["error"]["code"],
        "model_unavailable"
    );
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["roles"][0]["prompt"] = json!("Updated requirements");
    handler
        .personal_stand_in_settings(json!({"userId":7,"settings":settings}), true)
        .await
        .unwrap();
    let state = store.stand_in_processing_state(7).unwrap();
    assert!(state["error"].is_null());
    assert!(
        chrono::DateTime::parse_from_rfc3339(state["nextCheckAt"].as_str().unwrap()).unwrap()
            > chrono::Utc::now() + chrono::Duration::minutes(4)
    );
}

#[tokio::test]
async fn manual_checks_wait_for_busy_processing_and_revalidate_paused_identity() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    let gate = handler.task_send_gate("stand-in-processing:7");
    let guard = gate.lock().await;
    let check = handler.check_stand_in_processing(json!({"userId":7}));
    tokio::pin!(check);
    assert!(tokio::time::timeout(Duration::from_millis(10), &mut check)
        .await
        .is_err());
    settings["primary"] = json!({"enabled":false,"prompt":"","preferences":""});
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    drop(guard);
    assert_eq!(check.await.unwrap_err().code, "bad_request");
    let state = store.stand_in_processing_state(7).unwrap();
    assert!(state["error"].is_null());
    assert!(state["nextCheckAt"].is_string());
    assert!(handler.local_task_links(true).is_empty());
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn coordination_snapshot_for_test(
        &self,
        store: &LocalTaskStore,
        user: i64,
    ) -> Result<Value, AppIpcError> {
        let settings = store.personal_stand_in(user, &self.device_id).unwrap();
        self.coordination_rpc("runtime.coordination.snapshot",json!({"contextId":format!("personal:{user}"),"revision":LocalTaskStore::coordination_configuration_version(&settings)})).await
    }
}

#[tokio::test]
async fn router_migrates_legacy_connection_events_without_crossing_role_timing() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    let mut second = settings["roles"][0].clone();
    second["id"] = json!("immediate");
    second["connections"][0]["policy"]["immediate"] = json!(true);
    settings["roles"].as_array_mut().unwrap().push(second);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let mut event = connection_event();
    event.as_object_mut().unwrap().remove("roleScoped");
    event["roleIds"] = json!(["default", "immediate"]);
    let original = store
        .enqueue_stand_in_event(7, json!("legacy"), event)
        .unwrap();
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    let events = snapshot["events"].as_array().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(
        events
            .iter()
            .filter(|event| event["processingMode"] == "immediate")
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| event["processingMode"] == "silent")
            .count(),
        1
    );
    assert!(events
        .iter()
        .all(|event| event["receivedAt"] == original["createdAt"]));
    assert!(handler.local_task_links(true).is_empty());
}

#[tokio::test]
async fn verified_reply_is_recorded_in_original_work_and_cannot_be_redirected() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    let mut event = connection_event();
    let work = store
        .ingest_stand_in_message(7, "default", &event["source"], &event["message"], None)
        .unwrap();
    let work_id = work["id"].as_str().unwrap();
    handler.upsert_local_task(RuntimeTaskLink {local_task_id:work_id.into(),status:"active".into(),interaction_status:Some(INTERACTION_AWAITING_USER_REPLY.into()),runtime_handle:json!({"origin":{"type":"connection_work","initiatedBy":"stand_in","userId":7,"standInId":"default"}}),..Default::default()});
    event["message"]["quotedMessageId"] = event["message"]["id"].clone();
    event["message"]["id"] = json!("reply");
    let event = store
        .enqueue_stand_in_event(7, json!("reply"), event)
        .unwrap();
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert_eq!(snapshot["events"][0]["binding"]["workId"], work_id);
    assert_eq!(snapshot["events"][0]["binding"]["awaitingUser"], true);
    let mut command = json!({"contextId":"personal:7","snapshotId":snapshot["id"],"actions":[{"kind":"wait_for_work","workId":"foreign-work","eventIds":[event["id"]]}],"nextWakeAt":null});
    assert_eq!(
        handler
            .coordination_rpc("runtime.coordination.commit", command.clone())
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    command["actions"][0]["workId"] = json!(work_id);
    let receipt = handler
        .coordination_rpc("runtime.coordination.commit", command.clone())
        .await
        .unwrap();
    assert_eq!(
        handler
            .coordination_rpc("runtime.coordination.commit", command)
            .await
            .unwrap(),
        receipt
    );
    assert_eq!(store.stand_in_actions(7).unwrap().len(), 1);
    assert_eq!(store.stand_in_messages(7, work_id).unwrap().len(), 2);
    assert!(handler.local_task_link(&task_id(7)).is_none());
    assert!(handler
        .stand_in_processing_status(json!({"userId":7}))
        .unwrap()
        .get("routerSnapshot")
        .is_none());
}

#[tokio::test]
async fn a_coordinator_wait_started_after_snapshot_cannot_have_its_batch_rotated() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    let event = store
        .enqueue_stand_in_event(7, json!("late-wait"), connection_event())
        .unwrap();
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    let before = store.stand_in_processing_state(7).unwrap();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: task_id(7),
        status: "active".into(),
        interaction_status: Some("waitingForUserInput".into()),
        ..Default::default()
    });
    let error=handler.coordination_rpc("runtime.coordination.commit",json!({"contextId":"personal:7","snapshotId":snapshot["id"],"actions":[{"kind":"assess","eventIds":[event["id"]]}],"assessmentInstructions":"Assess only authorized intake","nextWakeAt":null})).await.unwrap_err();
    assert_eq!(error.code, "stale_context");
    assert_eq!(store.stand_in_processing_state(7).unwrap(), before);
    assert!(store.stand_in_actions(7).unwrap().is_empty());
}

#[tokio::test]
async fn a_source_reply_is_recorded_when_approval_starts_after_the_snapshot() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _) = fixture(root.path());
    let mut event = connection_event();
    let work = store
        .ingest_stand_in_message(7, "default", &event["source"], &event["message"], None)
        .unwrap();
    let work_id = work["id"].as_str().unwrap();
    let mut link = RuntimeTaskLink {
        local_task_id: work_id.into(),
        status: "active".into(),
        runtime_handle: json!({"origin":{"type":"connection_work","initiatedBy":"stand_in","userId":7,"standInId":"default"}}),
        ..Default::default()
    };
    handler.upsert_local_task(link.clone());
    event["message"]["quotedMessageId"] = event["message"]["id"].clone();
    event["message"]["id"] = json!("late-approval");
    let event = store
        .enqueue_stand_in_event(7, json!("late-approval"), event)
        .unwrap();
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert_eq!(snapshot["events"][0]["binding"]["awaitingUser"], false);
    link.interaction_status = Some("waitingForApproval".into());
    handler.upsert_local_task(link);
    handler.coordination_rpc("runtime.coordination.commit",json!({"contextId":"personal:7","snapshotId":snapshot["id"],"actions":[{"kind":"continue_work","workId":work_id,"eventIds":[event["id"]]}],"nextWakeAt":null})).await.unwrap();
    let messages = store.stand_in_messages(7, work_id).unwrap();
    assert_eq!(messages.len(), 2);
    assert!(messages
        .iter()
        .any(|message| message["id"] == "late-approval"));
    assert_eq!(store.stand_in_events(7).unwrap()[0]["status"], "pending");
    assert_eq!(
        handler
            .local_task_link(work_id)
            .unwrap()
            .interaction_status
            .as_deref(),
        Some("waitingForApproval")
    );
    assert!(handler.local_task_link(&task_id(7)).is_none());
}

#[tokio::test]
async fn primary_created_work_feedback_stays_owned_and_requires_semantic_assessment() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, settings) = fixture(root.path());
    let primary = stand_in_identities(&settings)
        .into_iter()
        .find(|role| role["id"] == "@primary")
        .unwrap();
    let link = RuntimeTaskLink {
        local_task_id: "primary-created".into(),
        status: "done".into(),
        runtime_handle: json!({"origin":{"type":"stand_in_task","initiatedBy":"stand_in","userId":7,"standInId":"@primary"}}),
        ..Default::default()
    };
    handler
        .validate_followup_role(&store, 7, &primary, &link)
        .await
        .unwrap();
    assert!(handler
        .validate_followup_role(&store, 8, &primary, &link)
        .await
        .is_err());
    assert!(handler
        .validate_followup_role(&store, 7, &settings["roles"][0], &link)
        .await
        .is_err());
    handler.upsert_local_task(link);
    let event = store
        .enqueue_stand_in_event(
            7,
            json!("primary-feedback"),
            json!({"kind":"work_state","taskId":"primary-created","roleIds":["@primary"]}),
        )
        .unwrap();
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert_eq!(snapshot["events"][0]["id"], event["id"]);
    assert!(
        snapshot["events"][0]["binding"].is_null(),
        "Completion feedback must not echo an automatic continuation into itself"
    );
}

#[tokio::test]
async fn direct_connection_intake_supplies_a_native_dispatch_without_starting_assessment() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    settings["roles"][0]["prompt"] =
        json!("Prepare answers to deployment questions from this connected group.");
    settings["roles"][0]["connections"][0]["policy"]["immediate"] = json!(true);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    store
        .enqueue_stand_in_event(7, json!("direct-input"), connection_event())
        .unwrap();
    let snapshot = handler
        .coordination_snapshot_for_test(&store, 7)
        .await
        .unwrap();
    assert_eq!(
        snapshot["events"][0]["dispatch"],
        json!({"roleId":"default"})
    );
    assert_eq!(snapshot["events"][0]["processingMode"], "immediate");
    assert!(handler.local_task_links(true).is_empty());
    assert!(store.stand_in_actions(7).unwrap().is_empty());
    assert!(store.stand_in_processing_state(7).unwrap()["batchId"].is_null());
}

#[test]
fn intake_rechecks_collection_partition_without_changing_resource_authority() {
    let handler = RuntimeWorkRpcHandler::new("mac", "unused");
    let source = json!({"providerId":"example/events","profile":"account","kind":"resource","id":"shared","collectionKey":"selected:v1","enabledAfter":"2026-11-04T00:00:00Z","policy":{"automatic":true,"askBeforeAct":true}});
    let role = json!({"id":"selected","connections":[source]});
    let mut event = json!({"kind":"connection","roleIds":["selected"],"source":source,"message":{"at":"2026-11-05T00:00:00Z"}});
    assert!(handler.validate_intake_role(&role, &event).is_ok());
    event["source"]["collectionKey"] = json!("another:v1");
    assert_eq!(
        handler
            .validate_intake_role(&role, &event)
            .unwrap_err()
            .code,
        "source_removed"
    );
    event["source"]
        .as_object_mut()
        .unwrap()
        .remove("collectionKey");
    assert_eq!(
        handler
            .validate_intake_role(&role, &event)
            .unwrap_err()
            .code,
        "source_removed"
    );
    assert!(stand_in_connection(&role, &event["source"]).is_some());
}

#[tokio::test]
async fn deferred_backlog_does_not_starve_new_due_events_or_lose_the_earliest_future_wake() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, settings) = fixture(root.path());
    let now = chrono::Utc::now();
    let mut earliest = Value::Null;
    for index in 0..120 {
        let mut event = connection_event();
        event["message"]["id"] = json!(format!("future-{index}"));
        event["notBefore"] = json!((now
            + chrono::Duration::hours(1)
            + chrono::Duration::seconds(120 - index))
        .to_rfc3339());
        earliest = store
            .enqueue_stand_in_event(7, json!(["future", index]), event)
            .unwrap();
    }
    let due = store
        .enqueue_stand_in_event(7, json!("new-due"), connection_event())
        .unwrap();
    let mut elapsed = connection_event();
    elapsed["notBefore"] = json!((now - chrono::Duration::minutes(1)).to_rfc3339());
    let elapsed = store
        .enqueue_stand_in_event(7, json!("elapsed"), elapsed)
        .unwrap();
    let events = handler
        .authorized_coordination_events(&store, 7, &settings)
        .await
        .unwrap();
    assert_eq!(events.len(), 100);
    assert_eq!(events[0]["id"], due["id"]);
    assert_eq!(events[1]["id"], elapsed["id"]);
    assert_eq!(events[2]["id"], earliest["id"]);
    assert_eq!(events[2]["notBefore"], earliest["notBefore"]);
    assert!(events[2..]
        .windows(2)
        .all(|pair| pair[0]["notBefore"].as_str() <= pair[1]["notBefore"].as_str()));
    assert_eq!(store.stand_in_events(7).unwrap().len(), 122);
    assert!(store
        .stand_in_events(7)
        .unwrap()
        .iter()
        .all(|event| event["status"] == "pending"));
}

#[tokio::test]
async fn paused_and_removed_source_backlogs_do_not_occupy_the_eligible_event_budget() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    let mut paused = settings["roles"][0].clone();
    paused["id"] = json!("paused");
    paused["enabled"] = json!(false);
    settings["roles"].as_array_mut().unwrap().push(paused);
    let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    for index in 0..120 {
        let mut invalid = connection_event();
        invalid["source"]["id"] = json!("removed-source");
        store
            .enqueue_stand_in_event(7, json!(["removed", index]), invalid)
            .unwrap();
        let mut paused = connection_event();
        paused["roleIds"] = json!(["paused"]);
        store
            .enqueue_stand_in_event(7, json!(["paused", index]), paused)
            .unwrap();
    }
    let due = store
        .enqueue_stand_in_event(7, json!("valid-after-backlog"), connection_event())
        .unwrap();
    let events = handler
        .authorized_coordination_events(&store, 7, &settings)
        .await
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["id"], due["id"]);
    let stored = store.stand_in_events(7).unwrap();
    assert_eq!(
        stored
            .iter()
            .filter(|event| event["status"] == "cancelled")
            .count(),
        120
    );
    assert_eq!(
        stored
            .iter()
            .filter(|event| event["status"] == "pending")
            .count(),
        121
    );
    assert!(store.stand_in_actions(7).unwrap().is_empty());
}

#[tokio::test]
async fn private_personal_coordinator_routes_an_owned_event_and_denies_other_scopes() {
    use crate::local::app_ipc::AppIpcServer;
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    settings["roles"][0]["prompt"] = json!("Investigate incoming deployment questions");
    settings["roles"][0]["connections"][0]["policy"]["immediate"] = json!(true);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let event = store
        .enqueue_stand_in_event(7, json!(["owned"]), connection_event())
        .unwrap();
    store
        .enqueue_stand_in_event(8, json!(["foreign"]), connection_event())
        .unwrap();
    *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
        backend_url: "http://127.0.0.1:1".into(),
        auth_token: "fixture-session".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    });
    let connection = handler.backend_connection.clone();
    let socket = AppIpcServer::new()
        .with_personal_coordination_owner(7)
        .with_runtime_work_handler(handler);
    let context = socket
        .dispatch("runtime.coordination.contexts", json!({"userId":8}))
        .await
        .unwrap();
    assert_eq!(context["contexts"].as_array().unwrap().len(), 1);
    assert_eq!(context["contexts"][0]["id"], "personal:7");
    for (method, params) in [
        (
            "runtime.coordination.snapshot",
            json!({"contextId":"personal:8"}),
        ),
        (
            "runtime.coordination.snapshot",
            json!({"contextId":"project:other"}),
        ),
        (
            "runtime.coordination.wake",
            json!({"contextId":"personal:7"}),
        ),
        ("runtime.tasks.list", json!({})),
        ("runtime.connections.cli", json!({})),
    ] {
        assert_eq!(
            socket.dispatch(method, params).await.unwrap_err().code,
            "permission_denied"
        );
    }
    let snapshot = socket
        .dispatch(
            "runtime.coordination.snapshot",
            json!({
                "contextId":"personal:7", "revision":context["contexts"][0]["revision"]
            }),
        )
        .await
        .unwrap();
    assert_eq!(snapshot["events"][0]["id"], event["id"]);
    let commit = json!({"contextId":"personal:7", "snapshotId":snapshot["id"],
        "nextWakeAt":null, "actions":[{"kind":"dispatch_work","roleId":"default","eventIds":[event["id"]]}]});
    socket
        .dispatch("runtime.coordination.commit", commit.clone())
        .await
        .unwrap();
    socket
        .dispatch("runtime.coordination.commit", commit)
        .await
        .unwrap();
    assert_eq!(store.stand_in_actions(7).unwrap().len(), 1);
    assert!(store.stand_in_actions(8).unwrap().is_empty());

    connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .authenticated_user_id = Some(8);
    assert_eq!(
        socket
            .dispatch("runtime.coordination.contexts", json!({}))
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
}

#[test]
fn paused_primary_hides_stale_coordinator_failure_from_processing_status() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: task_id(7),
        runtime: "codex".into(),
        status: "failed".into(),
        runtime_handle: json!({
            "origin": {"type": "stand_in_coordinator", "userId": 7},
            "lastError": "previous failure"
        }),
        ..Default::default()
    });

    let active = handler
        .stand_in_processing_status(json!({"userId": 7}))
        .unwrap();
    assert_eq!(active["error"]["code"], "coordinator_failed");

    settings["primary"]["enabled"] = json!(false);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let paused = handler
        .stand_in_processing_status(json!({"userId": 7}))
        .unwrap();
    assert!(paused["error"].is_null());
}

#[test]
fn processing_status_isolates_invalid_personal_settings_and_preserves_diagnostics() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, _settings) = fixture(root.path());
    store
        .enqueue_stand_in_event(7, json!("isolated"), connection_event())
        .unwrap();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: task_id(7),
        runtime: "codex".into(),
        status: "failed".into(),
        runtime_handle: json!({
            "origin": {"type": "stand_in_coordinator", "userId": 7},
            "lastError": "previous failure"
        }),
        ..Default::default()
    });
    let connection = rusqlite::Connection::open(handler.task_store_path.as_ref()).unwrap();
    connection
        .execute(
            "UPDATE loop_items SET metadata = ?1 WHERE id = 'personal-stand-in:7'",
            rusqlite::params![json!({
                "userId": 7,
                "executionDeviceId": "mac",
                "primary": {
                    "enabled": true,
                    "teamRef": 123,
                    "dingtalk": [],
                    "connections": []
                },
                "roles": []
            })
            .to_string()],
        )
        .unwrap();
    assert!(store.personal_stand_in(7, &handler.device_id).is_err());

    let status = handler
        .stand_in_processing_status(json!({"userId": 7}))
        .unwrap();
    assert_eq!(status["pendingCount"], 1);
    assert_eq!(status["taskId"], task_id(7));
    assert!(status["actions"].is_array());
    assert!(status["feedbackAttention"].is_object());
    assert_eq!(status["error"]["code"], "coordinator_failed");
}

#[tokio::test]
async fn implicit_primary_is_materialized_and_prepares_coordination_assessment() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    handler.turn_queue_path = Arc::new(root.path().join("turn-queue.json"));
    handler.command_journal = Arc::new(Mutex::new(Default::default()));
    handler.turn_scheduler = Arc::new(Mutex::new(RuntimeTurnScheduler::new(
        RuntimeSettings::default(),
        VecDeque::new(),
    )));
    handler.active_goal_turns = Arc::new(Mutex::new(Default::default()));
    super::super::tests::native_history_test_support::install_native_model_discovery(
        &mut handler,
        root.path(),
    );
    fs::write(
        root.path().join("config_read.json"),
        json!({"config":{"model":"gpt-test","model_provider":"local-gateway"}}).to_string(),
    )
    .unwrap();
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let settings = store.personal_stand_in(7, "mac").unwrap();
    assert!(
        settings["primary"].is_null(),
        "Fresh personal settings must start with an implicit primary"
    );

    let mut state = store.stand_in_processing_state(7).unwrap();
    state["batchId"] = json!("batch-implicit");
    store.save_stand_in_processing_state(7, &state).unwrap();
    let action = json!({
        "id": "assess-implicit",
        "kind": "assess",
        "batchId": "batch-implicit",
        "arguments": {"instructions": "Assess batch"}
    });

    let prepared = handler
        .prepare_coordination_assessment(&store, 7, &settings, &action)
        .await
        .unwrap();
    assert_eq!(
        prepared["executionRequest"]["origin"]["type"],
        "stand_in_coordinator"
    );
    assert_eq!(
        prepared["executionRequest"]["runtime_permission_profile"],
        ":read-only"
    );
    let materialized = store.personal_stand_in(7, "mac").unwrap();
    let team_ref = materialized["primary"]["teamRef"].as_str().unwrap();
    assert!(team_ref.starts_with("stand-in-team-"));
    assert!(store.personal_execution_team(7, team_ref).is_ok());

    let mut paused = materialized;
    paused["primary"]["enabled"] = json!(false);
    let paused = store.save_personal_stand_in(7, "mac", paused).unwrap();
    let paused_error = handler
        .execute_coordination_assessment(&store, 7, &paused, &action)
        .await
        .unwrap_err();
    assert_eq!(paused_error.code, "stale_context");

    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
}

#[tokio::test]
async fn enabled_responsibilities_wake_a_quiet_coordinator_without_replaying_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    settings["primary"]["prompt"] = json!("Track release readiness");
    settings["primary"]["initiative"] = json!({"mode":"suggest","reviewIntervalMinutes":240,"maxConcurrentWork":3,"allowCreateIssue":false,"includeExistingIssues":false});
    let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    assert!(store.stand_in_has_due_work(7).unwrap());
    let context = json!({"contextId":"personal:7","revision":LocalTaskStore::coordination_configuration_version(&settings)});
    let snapshot = handler
        .coordination_rpc("runtime.coordination.snapshot", context.clone())
        .await
        .unwrap();
    let event = &snapshot["events"][0];
    assert_eq!(event["kind"], "assistant_planning");
    assert_eq!(event["processingMode"], "immediate");
    assert!(event["dispatch"].is_null());
    let reopened = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();

    let pending = reopened.pending_stand_in_events(7).unwrap();
    assert_eq!(pending.len(), 1);
    let role = stand_in_identities(&settings).pop().unwrap();
    assert!(handler
        .dispatch_planned_work(
            &reopened,
            7,
            &role,
            &pending[0],
            &json!({"title":"Unauthorized","message":"Work"})
        )
        .await
        .is_err());
    let mut resolved = pending[0].clone();
    resolved["status"] = json!("handled");
    resolved["lastActionId"] = json!("original");
    reopened.save_stand_in_event(7, &resolved).unwrap();
    let state = reopened.stand_in_processing_state(7).unwrap();
    let entry = &state["planning"]["@primary"];
    assert_ne!(entry["eventId"], resolved["id"]);
    assert!(!reopened.stand_in_has_due_work(7).unwrap());
    assert!(reopened.pending_stand_in_events(7).unwrap().is_empty());
    reopened.save_stand_in_event(7, &resolved).unwrap();
    let action =
        json!({"id":"original","kind":"suggest_action","arguments":{"eventIds":[resolved["id"]]}});
    let replay = handler
        .execute_coordinator_action(&reopened, 7, &settings, &action)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(replay["alreadyHandled"], true);
    assert_eq!(
        reopened.stand_in_processing_state(7).unwrap()["planning"],
        state["planning"]
    );
    resolved["lastActionId"] = json!("foreign");
    assert!(reopened.save_stand_in_event(7, &resolved).is_err());
    let mut disabled = settings;
    disabled["primary"]["initiative"]["mode"] = json!("reactive");
    let disabled = store.save_personal_stand_in(7, "mac", disabled).unwrap();
    assert!(handler
        .validate_intake_role(&stand_in_identities(&disabled).pop().unwrap(), &pending[0])
        .is_err());
}

#[tokio::test]
async fn planning_task_without_command_receipt_does_not_consume_the_review() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut settings) = fixture(root.path());
    settings["primary"]["prompt"] = json!("Track release readiness");
    settings["primary"]["initiative"] = json!({"mode":"autonomous","reviewIntervalMinutes":240,"maxConcurrentWork":1,"allowCreateIssue":false,"includeExistingIssues":false});
    let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let event = store.pending_stand_in_events(7).unwrap().pop().unwrap();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: planning::task_id(&event),
        status: "active".into(),
        running: true,
        runtime_handle: json!({"origin":{"type":"stand_in_task","initiatedBy":"stand_in","userId":7,
            "standInId":"@primary","planningEvent":event["id"],"planningRevision":event["planningRevision"]}}),
        ..Default::default()
    });
    let action = json!({"id":"create","kind":"create_work","arguments":{"eventIds":[event["id"]],
        "roleId":"@primary","title":"Release","message":"Check the release notes"}});
    let error = handler
        .execute_coordinator_action(&store, 7, &settings, &action)
        .await
        .unwrap_err();
    assert_eq!(error.code, "command_recovery_required");
    assert_eq!(store.pending_stand_in_events(7).unwrap(), vec![event]);
}
