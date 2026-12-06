use super::*;

fn fixture() -> (Value, Value) {
    let config = json!({"wework_model_kind":"model-interface", "model_id":"upstream",
        "model_provider":"local-source", "api_key":"task-secret", "base_url":"https://model.invalid"});
    let payload = json!({"taskId":"remote-task", "commandId":"command-1", "executionRequest":{
        "user_id":7,"model_config":config}});
    let binding = json!({"kind":"submitted_interface","actorUserId":7,"deviceId":"target",
        "taskId":"remote-task","commandId":"command-1","modelConfig":config});
    (payload, binding)
}

fn bind(handler: &RuntimeWorkRpcHandler) -> ExecutionRequest {
    let (mut payload, binding) = fixture();
    handler
        .bind_submitted_interface(
            "runtime.tasks.create",
            &mut payload,
            Some(SubmittedInterfaceSource::Fixture(&binding)),
        )
        .unwrap()
        .unwrap()
        .retain();
    serde_json::from_value(payload["executionRequest"].clone()).unwrap()
}

#[test]
fn submitted_interface_rejects_every_binding_identity_mismatch() {
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    for (key, value) in [
        ("actorUserId", json!(8)),
        ("deviceId", json!("foreign")),
        ("taskId", json!("other")),
        ("commandId", json!("other")),
        ("modelConfig", json!({})),
    ] {
        let (mut payload, mut binding) = fixture();
        binding[key] = value;
        assert_eq!(
            handler
                .bind_submitted_interface(
                    "runtime.tasks.create",
                    &mut payload,
                    Some(SubmittedInterfaceSource::Fixture(&binding))
                )
                .err()
                .unwrap()
                .code,
            "RUNNER_MODEL_BINDING_INVALID"
        );
    }
    assert!(handler.submitted_model_bindings.lock().unwrap().is_empty());
}

#[test]
fn submitted_interface_keeps_the_inbound_backend_if_the_active_connection_changes() {
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
        backend_url: "https://replacement.example".into(),
        ..Default::default()
    });
    let (mut payload, binding) = fixture();
    let socket: (
        String,
        wegent_execution_contracts::ipc::SocketConnectionBinding,
    ) = ("https://original.example".into(), Arc::new(|| true));
    let source = SubmittedInterfaceSource::from_socket(&binding, Some(&socket)).unwrap();
    let pending = handler
        .bind_submitted_interface("runtime.tasks.create", &mut payload, Some(source))
        .unwrap()
        .unwrap();

    assert_eq!(
        payload["executionRequest"][BINDING_KEY]["backendUrl"],
        "https://original.example"
    );
    let mut request = execution_request(&payload).unwrap();
    assert_eq!(
        handler
            .resolve_submitted_interface(&mut request, "remote-task")
            .unwrap_err()
            .code,
        "RUNNER_MODEL_BINDING_INVALID"
    );
    drop(pending);
    assert!(handler.submitted_model_bindings.lock().unwrap().is_empty());
}

#[test]
fn submitted_create_retains_the_model_under_the_first_sequence_command() {
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    let (mut payload, mut binding) = fixture();
    payload["initialMessageSequence"] = json!({"id":"sequence-1"});
    binding["generatedCommandId"] = json!(true);

    let registration = handler
        .bind_submitted_interface(
            "runtime.tasks.create",
            &mut payload,
            Some(SubmittedInterfaceSource::Fixture(&binding)),
        )
        .unwrap()
        .unwrap();
    assert_eq!(payload["commandId"], "sequence-1");
    let mut request = execution_request(&payload).unwrap();
    request
        .extra
        .insert("runtime_command_id".into(), json!("sequence-1"));
    assert!(handler
        .resolve_submitted_interface(&mut request, "remote-task")
        .unwrap());
    assert_eq!(request.model_config["api_key"], "task-secret");
    drop(registration);
}

#[tokio::test]
async fn submitted_send_and_interrupt_release_only_their_own_registration() {
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    let (payload, binding) = fixture();
    let mut send = payload.clone();
    let send_binding = handler
        .stage_submitted_send(
            &mut send,
            Some(SubmittedInterfaceSource::Fixture(&binding)),
            "remote-task",
        )
        .await
        .unwrap()
        .unwrap();
    let mut interrupt = payload;
    let interrupt_binding = handler
        .bind_submitted_interface(
            "runtime.tasks.interrupt_and_send",
            &mut interrupt,
            Some(SubmittedInterfaceSource::Fixture(&binding)),
        )
        .unwrap()
        .unwrap();

    drop(send_binding);
    let mut request = execution_request(&interrupt).unwrap();
    assert!(handler
        .resolve_submitted_interface(&mut request, "remote-task")
        .unwrap());
    drop(interrupt_binding);
    assert!(handler.submitted_model_bindings.lock().unwrap().is_empty());
}

#[test]
fn submitted_interface_metadata_alone_never_authorizes_credentials() {
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    let (_, mut metadata) = fixture();
    metadata.as_object_mut().unwrap().remove("modelConfig");
    let mut request = ExecutionRequest::default();
    request.extra.insert("user_id".into(), json!(7));
    request.extra.insert(BINDING_KEY.into(), metadata);
    assert_eq!(
        handler
            .resolve_local_model_reference(&mut request, "remote-task")
            .unwrap_err()
            .code,
        "RUNNER_MODEL_UNAVAILABLE"
    );
}

#[test]
fn submitted_interface_is_not_reusable_by_another_task_actor_or_command() {
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    let original = bind(&handler);
    let mut request = original.clone();
    assert_eq!(
        handler
            .resolve_local_model_reference(&mut request, "other-task")
            .unwrap_err()
            .code,
        "RUNNER_MODEL_BINDING_INVALID"
    );
    request = original.clone();
    request
        .extra
        .insert("runtime_command_id".into(), json!("different-command"));
    assert_eq!(
        handler
            .resolve_local_model_reference(&mut request, "remote-task")
            .unwrap_err()
            .code,
        "RUNNER_MODEL_BINDING_INVALID"
    );
    request = original.clone();
    request.extra.insert("user_id".into(), json!(8));
    assert_eq!(
        handler
            .resolve_local_model_reference(&mut request, "remote-task")
            .unwrap_err()
            .code,
        "RUNNER_MODEL_BINDING_INVALID"
    );
    request = original;
    request.extra.get_mut(BINDING_KEY).unwrap()["commandId"] = json!("other-command");
    assert_eq!(
        handler
            .resolve_local_model_reference(&mut request, "remote-task")
            .unwrap_err()
            .code,
        "RUNNER_MODEL_UNAVAILABLE"
    );
}

#[test]
fn same_model_fork_can_fork_again_with_its_own_submitted_interface() {
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    let original = bind(&handler);
    let mut request = original.clone();
    let mut child_config = None;
    for (source, child, effort, summary, speed) in [
        ("remote-task", "child-task", "high", "detailed", "priority"),
        ("child-task", "grandchild-task", "low", "concise", "flex"),
    ] {
        let source_command = request.extra[BINDING_KEY]["commandId"].clone();
        let source_binding = handler
            .fork_submitted_interface_identity(&request, source)
            .unwrap()
            .unwrap();
        super::super::creation::apply_creation_options(
            &mut request,
            &json!({"modelOptions": {"reasoning": effort, "summary": summary, "speed": speed}}),
        )
        .unwrap();
        let expected_config = request.model_config.clone();
        handler
            .bind_forked_submitted_interface(&mut request, source_binding, child)
            .unwrap();
        let mut handle = json!({});
        store_runtime_execution_request(&mut handle, &request);
        assert!(!handle.to_string().contains("task-secret"));
        let persisted = &handle["executionRequest"];
        assert_eq!(persisted[BINDING_KEY]["taskId"], child);
        assert_ne!(persisted[BINDING_KEY]["commandId"], source_command);
        assert_eq!(
            persisted[BINDING_KEY]["commandId"],
            persisted["runtime_command_id"]
        );
        request = serde_json::from_value(persisted.clone()).unwrap();
        assert_eq!(
            handler
                .resolve_local_model_reference(&mut request, source)
                .unwrap_err()
                .code,
            "RUNNER_MODEL_BINDING_INVALID"
        );
        handler
            .resolve_local_model_reference(&mut request, child)
            .unwrap();
        assert_eq!(request.model_config, expected_config);
        assert_eq!(request.model_config["reasoning"]["effort"], effort);
        assert_eq!(request.model_config["reasoning"]["summary"], summary);
        assert_eq!(request.model_config["service_tier"], speed);
        assert_eq!(request.model_config["api_key"], "task-secret");
        if source == "remote-task" {
            child_config = Some(request.clone());
        }
    }
    let mut first_child = child_config.unwrap();
    handler
        .resolve_local_model_reference(&mut first_child, "child-task")
        .unwrap();
    assert_eq!(first_child.model_config["reasoning"]["effort"], "high");
    assert_eq!(first_child.model_config["reasoning"]["summary"], "detailed");
    assert_eq!(first_child.model_config["service_tier"], "priority");
    let mut parent = original.clone();
    handler
        .resolve_local_model_reference(&mut parent, "remote-task")
        .unwrap();
    assert_eq!(parent.model_config, original.model_config);
}

#[test]
fn submitted_interface_snapshot_has_no_credentials_and_restart_requires_restore() {
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    let request = bind(&handler);
    let mut handle = json!({});
    store_runtime_execution_request(&mut handle, &request);
    assert!(!handle.to_string().contains("task-secret"));
    assert_eq!(
        handle["executionRequest"][BINDING_KEY]["commandId"],
        "command-1"
    );
    let restarted = RuntimeWorkRpcHandler::new("target", "unused");
    let mut restored = serde_json::from_value(handle["executionRequest"].clone()).unwrap();
    assert_eq!(
        restarted
            .resolve_local_model_reference(&mut restored, "remote-task")
            .unwrap_err()
            .code,
        "RUNNER_MODEL_UNAVAILABLE"
    );
}

#[test]
fn submitted_interface_command_binding_is_immutable_and_task_cleanup_removes_secrets() {
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    let mut request = bind(&handler);
    let (mut payload, mut binding) = fixture();
    payload["executionRequest"]["model_config"]["api_key"] = json!("different-secret");
    binding["modelConfig"] = payload["executionRequest"]["model_config"].clone();
    assert_eq!(
        handler
            .bind_submitted_interface(
                "runtime.tasks.send",
                &mut payload,
                Some(SubmittedInterfaceSource::Fixture(&binding))
            )
            .err()
            .unwrap()
            .code,
        "RUNNER_MODEL_BINDING_INVALID"
    );
    handler
        .resolve_local_model_reference(&mut request, "remote-task")
        .unwrap();
    assert_eq!(request.model_config["api_key"], "task-secret");
    handler.forget_runtime_model_config("remote-task");
    assert!(handler.submitted_model_bindings.lock().unwrap().is_empty());
    assert_eq!(
        handler
            .resolve_local_model_reference(&mut request, "remote-task")
            .unwrap_err()
            .code,
        "RUNNER_MODEL_UNAVAILABLE"
    );
}
fn owner_input(handler: &RuntimeWorkRpcHandler) -> (Value, Value) {
    let (mut payload, mut binding) = fixture();
    let task = "stand-in-chat-7-primary";
    payload["taskId"] = json!(task);
    payload["clientUserMessageId"] = json!("owner-message-1");
    payload["executionRequest"]["origin"] = json!({"type":"stand_in_identity","userId":7});
    binding["taskId"] = json!(task);
    binding["deviceId"] = json!(handler.device_id);
    binding["generatedCommandId"] = json!(true);
    (payload, binding)
}

#[tokio::test]
async fn owner_replay_cannot_supply_credentials_to_a_restored_queued_command() {
    use command_journal::{CommandState, RuntimeCommand};

    let (handler, root) = super::super::tests::isolated_runtime_work_handler("submitted-replay");
    let (mut payload, binding) = owner_input(&handler);
    let prepared = handler
        .prepare_submitted_interface(
            "runtime.tasks.send",
            &mut payload,
            Some(SubmittedInterfaceSource::Fixture(&binding)),
        )
        .unwrap()
        .unwrap();
    let task = payload["taskId"].as_str().unwrap();
    let live_binding = handler
        .register_submitted_interface(prepared, task)
        .unwrap()
        .unwrap();
    let mut request = execution_request(&payload).unwrap();
    apply_runtime_payload_metadata(&mut request, &payload);
    let turn = SpawnTurnRequest::new(task.into(), "codex".into(), request);
    let command = RuntimeCommand::from_turn(&turn, CommandState::Queued)
        .unwrap()
        .unwrap();
    let key = command.key();
    assert!(command.id.starts_with("stand-in-owner-input:"));
    let journal = [(key, command)].into_iter().collect();
    turns::write_runtime_turn_state(
        &handler.turn_queue_path,
        &VecDeque::from([turn]),
        &HashMap::new(),
        &journal,
    )
    .unwrap();
    let restored = turns::read_runtime_turn_state(&handler.turn_queue_path).unwrap();
    let mut saved = restored.queued_turns.front().unwrap().request.clone();
    *handler.command_journal.lock().unwrap() = restored.commands;
    handler
        .startup_recovery_deferred
        .store(true, Ordering::Release);

    let (mut replay, mut replay_binding) = owner_input(&handler);
    replay["commandId"] = json!("new-gateway-command");
    replay_binding["commandId"] = replay["commandId"].clone();
    replay["executionRequest"]["model_config"]["api_key"] = json!("replacement-secret");
    replay_binding["modelConfig"] = replay["executionRequest"]["model_config"].clone();
    let live_receipt = handler
        .dispatch_with_personal_control(
            "runtime.tasks.send",
            replay.clone(),
            false,
            None,
            Some(SubmittedInterfaceSource::Fixture(&replay_binding)),
        )
        .await
        .unwrap();
    let mut live_request = saved.clone();
    assert!(handler
        .resolve_submitted_interface(&mut live_request, task)
        .unwrap());
    assert_eq!(live_request.model_config["api_key"], "task-secret");
    drop(live_binding);
    handler.forget_submitted_interfaces(task);
    let receipt = handler
        .dispatch_with_personal_control(
            "runtime.tasks.send",
            replay,
            false,
            None,
            Some(SubmittedInterfaceSource::Fixture(&replay_binding)),
        )
        .await
        .unwrap();
    assert_eq!(receipt["commandId"], payload["commandId"]);
    assert_eq!(receipt["accepted"], true);
    assert_eq!(receipt, live_receipt);
    assert!(handler.submitted_model_bindings.lock().unwrap().is_empty());
    assert_eq!(
        handler
            .resolve_submitted_interface(&mut saved, task)
            .unwrap_err()
            .code,
        "RUNNER_MODEL_UNAVAILABLE"
    );
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn upgraded_owner_send_replays_legacy_queued_and_projected_terminal_receipts() {
    use command_journal::{CommandState, RuntimeCommand};

    let (handler, root) =
        super::super::tests::isolated_runtime_work_handler("submitted-legacy-replay");
    let (mut payload, mut binding) = owner_input(&handler);
    let task = payload["taskId"].as_str().unwrap().to_owned();
    let legacy = "remote-command-a936ac16-883f-450d-9683-e1e84addf62d";
    payload["commandId"] = json!(legacy);
    payload["message"] = json!("Continue this work");
    payload["executionRequest"]["subtask_id"] = json!("legacy-subtask");
    binding["commandId"] = json!(legacy);
    binding
        .as_object_mut()
        .unwrap()
        .remove("generatedCommandId");
    handler
        .prepare_submitted_interface(
            "runtime.tasks.send",
            &mut payload,
            Some(SubmittedInterfaceSource::Fixture(&binding)),
        )
        .unwrap();
    assert_eq!(payload["commandId"], legacy);

    let mut request = execution_request(&payload).unwrap();
    apply_runtime_payload_metadata(&mut request, &payload);
    let turn = SpawnTurnRequest::new(task.clone(), "codex".into(), request);
    let queued = RuntimeCommand::from_turn(&turn, CommandState::Queued)
        .unwrap()
        .unwrap();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: task.clone(),
        thread_id: Some("newer-thread".into()),
        runtime_handle: json!({
            "conversationSessions": [{"threadId":"native-thread","startedAt":1,"closedAt":2}],
            "origin": {"type":"stand_in_identity","userId":7,"deviceId":handler.device_id},
            "turnIdsBySubtask": {"legacy-subtask":"native-turn"},
            "userMessagePresentations": [
                {"clientUserMessageId":"owner-message-1","turnId":"native-turn"},
                {"clientUserMessageId":"guidance-message","turnId":"native-turn","guidance":true}
            ]
        }),
        ..Default::default()
    });
    handler
        .startup_recovery_deferred
        .store(true, Ordering::Release);

    let mut settled = queued.clone();
    settled.state = CommandState::Settled;
    settled.native = Some((1, "native-thread".into(), "native-turn".into()));
    // Match the retired request persisted by the old executor.
    settled.turn.request = ExecutionRequest {
        subtask_id: "legacy-subtask".into(),
        extra: [("user_id".into(), json!(7))].into_iter().collect(),
        ..Default::default()
    };
    let earlier_id = "remote-command-b936ac16-883f-450d-9683-e1e84addf62d";
    let mut earlier_payload = payload.clone();
    earlier_payload["commandId"] = json!(earlier_id);
    earlier_payload["executionRequest"][BINDING_KEY]["commandId"] = json!(earlier_id);
    earlier_payload["message"] = json!("Other input accepted under the same client message ID");
    let mut earlier_request = execution_request(&earlier_payload).unwrap();
    apply_runtime_payload_metadata(&mut earlier_request, &earlier_payload);
    let earlier_turn = SpawnTurnRequest::new(task.clone(), "codex".into(), earlier_request);
    let mut earlier = RuntimeCommand::from_turn(&earlier_turn, CommandState::Queued)
        .unwrap()
        .unwrap()
        .settle_guidance(None);
    earlier.accepted_at = queued.accepted_at - 1;

    let explicit_id = "remote-command-c936ac16-883f-450d-9683-e1e84addf62d";
    let mut explicit_payload = payload.clone();
    explicit_payload["commandId"] = json!(explicit_id);
    let mut explicit_binding = binding.clone();
    explicit_binding["commandId"] = json!(explicit_id);
    explicit_binding["generatedCommandId"] = json!(false);
    handler
        .prepare_submitted_interface(
            "runtime.tasks.send",
            &mut explicit_payload,
            Some(SubmittedInterfaceSource::Fixture(&explicit_binding)),
        )
        .unwrap();
    let mut explicit_request = execution_request(&explicit_payload).unwrap();
    apply_runtime_payload_metadata(&mut explicit_request, &explicit_payload);
    let explicit_turn = SpawnTurnRequest::new(task.clone(), "codex".into(), explicit_request);
    let mut explicit = RuntimeCommand::from_turn(&explicit_turn, CommandState::Started)
        .unwrap()
        .unwrap();
    assert_eq!(explicit.fingerprint, queued.fingerprint);
    explicit.native = Some((1, "native-thread".into(), "native-turn".into()));
    assert!(explicit.finish(Some(1), CommandState::Settled));
    assert_eq!(
        explicit.turn.request.extra[BINDING_KEY]["generatedCommandId"],
        false
    );

    for original in [queued, settled] {
        let journal = [
            (earlier.key(), earlier.clone()),
            (original.key(), original.clone()),
            (explicit.key(), explicit.clone()),
        ]
        .into_iter()
        .collect();
        let queue = if original.state == CommandState::Queued {
            VecDeque::from([turn.clone()])
        } else {
            VecDeque::new()
        };
        turns::write_runtime_turn_state(
            &handler.turn_queue_path,
            &queue,
            &HashMap::new(),
            &journal,
        )
        .unwrap();
        let mut restored = turns::read_runtime_turn_state(&handler.turn_queue_path).unwrap();
        let index = command_journal::restore_interrupted_turns(
            &handler.store,
            &mut restored,
            &handler.device_id,
        );
        *handler.legacy_owner_replays.lock().unwrap() = index;
        *handler.command_journal.lock().unwrap() = restored.commands;

        let (_, mut replay_binding) = owner_input(&handler);
        let mut replay = payload.clone();
        replay["commandId"] = json!("new-gateway-command");
        replay_binding["commandId"] = replay["commandId"].clone();
        replay["executionRequest"]["model_config"]["api_key"] = json!("replacement-secret");
        replay_binding["modelConfig"] = replay["executionRequest"]["model_config"].clone();
        let receipt = handler
            .dispatch_with_personal_control(
                "runtime.tasks.send",
                replay.clone(),
                false,
                None,
                Some(SubmittedInterfaceSource::Fixture(&replay_binding)),
            )
            .await
            .unwrap();
        assert_eq!(receipt, original.receipt());
        assert!(handler.submitted_model_bindings.lock().unwrap().is_empty());

        let mut explicit = replay.clone();
        let mut explicit_binding = replay_binding.clone();
        explicit_binding
            .as_object_mut()
            .unwrap()
            .remove("generatedCommandId");
        let staged = handler
            .stage_submitted_send(
                &mut explicit,
                Some(SubmittedInterfaceSource::Fixture(&explicit_binding)),
                &task,
            )
            .await
            .unwrap();
        assert_eq!(explicit["commandId"], replay["commandId"]);
        drop(staged);

        replay["message"] = json!("Different input");
        let error = handler
            .dispatch_with_personal_control(
                "runtime.tasks.send",
                replay,
                false,
                None,
                Some(SubmittedInterfaceSource::Fixture(&replay_binding)),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "command_conflict");
    }
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn retired_guidance_and_cancelled_queue_require_a_saved_client_binding() {
    use command_journal::{CommandState, RuntimeCommand};

    let (handler, root) =
        super::super::tests::isolated_runtime_work_handler("submitted-legacy-guidance");
    let (mut payload, mut binding) = owner_input(&handler);
    let task = payload["taskId"].as_str().unwrap().to_owned();
    let legacy = "remote-command-a936ac16-883f-450d-9683-e1e84addf62d";
    binding["commandId"] = json!(legacy);
    binding
        .as_object_mut()
        .unwrap()
        .remove("generatedCommandId");
    payload["commandId"] = json!(legacy);
    payload["message"] = json!("Continue this work");
    handler
        .prepare_submitted_interface(
            "runtime.tasks.send",
            &mut payload,
            Some(SubmittedInterfaceSource::Fixture(&binding)),
        )
        .unwrap();
    let mut request = execution_request(&payload).unwrap();
    apply_runtime_payload_metadata(&mut request, &payload);
    let turn = SpawnTurnRequest::new(task.clone(), "codex".into(), request);
    let mut guidance = RuntimeCommand::from_turn(&turn, CommandState::Queued)
        .unwrap()
        .unwrap();
    guidance.state = CommandState::Settled;
    guidance.guidance_turn_id = Some("native-turn".into());
    guidance.turn.request = ExecutionRequest {
        subtask_id: turn.request.subtask_id.clone(),
        extra: [("user_id".into(), json!(7))].into_iter().collect(),
        ..Default::default()
    };
    let mut link = RuntimeTaskLink {
        local_task_id: task.clone(),
        status: "archived".into(),
        thread_id: Some("newer-thread".into()),
        runtime_handle: json!({
            "conversationSessions": [{"threadId":"old-thread","startedAt":1,"closedAt":2}],
            "origin": {"type":"stand_in_identity","userId":7,"deviceId":handler.device_id},
            "userMessagePresentations": [
                {"clientUserMessageId":"owner-message-1","turnId":"native-turn",
                 "guidance":true,"content":"Continue this work"},
                {"clientUserMessageId":"distinct-client","turnId":"native-turn",
                 "guidance":true,"content":"Continue this work"}
            ]
        }),
        ..Default::default()
    };
    let mut cancelled = guidance.clone();
    cancelled.id = "remote-command-b936ac16-883f-450d-9683-e1e84addf62d".into();
    cancelled.guidance_turn_id = None;
    cancelled.state = CommandState::Cancelled;
    let mut restored = turns::RuntimeTurnQueueState {
        commands: [
            (guidance.key(), guidance.clone()),
            (cancelled.key(), cancelled),
        ]
        .into(),
        ..Default::default()
    };
    handler.upsert_local_task(link.clone());
    let index = command_journal::restore_interrupted_turns(
        &handler.store,
        &mut restored,
        &handler.device_id,
    );
    assert!(index.is_empty());

    store_runtime_execution_request(&mut link.runtime_handle, &turn.request);
    let saved = link
        .runtime_handle
        .as_object_mut()
        .unwrap()
        .remove("executionRequest")
        .unwrap();
    link.runtime_handle["execution_request"] = saved;
    handler.upsert_local_task(link);
    let index = command_journal::restore_interrupted_turns(
        &handler.store,
        &mut restored,
        &handler.device_id,
    );
    *handler.legacy_owner_replays.lock().unwrap() = index;
    *handler.command_journal.lock().unwrap() = restored.commands;
    handler
        .startup_recovery_deferred
        .store(true, Ordering::Release);

    let (_, mut replay_binding) = owner_input(&handler);
    payload["commandId"] = json!("new-gateway-command");
    replay_binding["commandId"] = payload["commandId"].clone();
    let receipt = handler
        .dispatch_with_personal_control(
            "runtime.tasks.send",
            payload.clone(),
            false,
            None,
            Some(SubmittedInterfaceSource::Fixture(&replay_binding)),
        )
        .await
        .unwrap();
    assert_eq!(receipt, guidance.receipt());
    assert!(handler.submitted_model_bindings.lock().unwrap().is_empty());

    payload["clientUserMessageId"] = json!("distinct-client");
    let error = handler
        .dispatch_with_personal_control(
            "runtime.tasks.send",
            payload,
            false,
            None,
            Some(SubmittedInterfaceSource::Fixture(&replay_binding)),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "task_archived");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn submitted_interface_encrypted_queue_also_contains_no_model_credentials() {
    let root = tempfile::tempdir().unwrap();
    let handler = RuntimeWorkRpcHandler::new("target", "unused");
    let request = bind(&handler);
    let turn = SpawnTurnRequest {
        scoped_followup: None,
        platform_command: None,
        task_kind: None,
        local_task_id: "remote-task".into(),
        runtime: "codex".into(),
        request,
        send_payload: Some(fixture().0),
        direct_thread_id: None,
        fork_thread_id: None,
        fork_thread_path: None,
        resume_thread_id: None,
        initial_thread_goal: None,
    };
    let queue = VecDeque::from([turn]);
    let path = root.path().join("queue.json");
    turns::write_runtime_turn_queue(&path, &queue).unwrap();
    let restored = turns::read_runtime_turn_state(&path).unwrap();
    let saved = restored.queued_turns.front().unwrap();
    assert!(!serde_json::to_string(saved)
        .unwrap()
        .contains("task-secret"));
    assert_eq!(saved.request.extra[BINDING_KEY]["commandId"], "command-1");
    assert_eq!(queue[0].request.model_config["api_key"], "task-secret");
    let mut continued = saved.request.clone();
    handler
        .resolve_local_model_reference(&mut continued, "remote-task")
        .unwrap();
    assert_eq!(continued.model_config["api_key"], "task-secret");
}
