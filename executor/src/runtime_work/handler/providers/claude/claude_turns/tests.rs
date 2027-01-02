use super::*;
use tokio::sync::broadcast::error::TryRecvError;

#[test]
fn claude_composer_policy_reaches_native_tool_review() {
    let mut device = ExecutionRequest::default();
    device
        .extra
        .insert("runtime_permission_profile".into(), Value::Null);
    approvals::validate_workspace_access(&device).unwrap();
    device
        .extra
        .insert("runtimePermissionProfile".into(), json!(":read-only"));
    assert!(approvals::validate_workspace_access(&device).is_err());
    for profile in [
        CODEX_READ_ONLY_PERMISSION_PROFILE,
        CODEX_WORKSPACE_PERMISSION_PROFILE,
    ] {
        let mut request = ExecutionRequest::default();
        request
            .extra
            .insert("runtime_permission_profile".into(), json!(profile));
        assert!(approvals::validate_workspace_access(&request).is_err());
    }
    for (approval, forced, expected) in [
        ("manual", false, true),
        ("ai", false, true),
        ("automatic", false, false),
        ("automatic", true, true),
    ] {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "runtime_permission_profile".into(),
            json!(CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE),
        );
        if forced {
            request
                .extra
                .insert("standInDelegation".into(), json!({"askBeforeAct":true}));
        }
        crate::runtime_work::util::apply_runtime_payload_metadata(
            &mut request,
            &json!({"modelSelection":{"options":{"commandApproval":approval}}}),
        );
        approvals::validate_workspace_access(&request).unwrap();
        approvals::configure_tool_review(&mut request);
        let command = crate::agents::build_claude_command(&request, "claude");
        let has_pair =
            |key: &str, value: &str| command.args().windows(2).any(|pair| pair == [key, value]);
        assert_eq!(has_pair("--permission-prompt-tool", "stdio"), expected);
        assert_eq!(has_pair("--permission-mode", "default"), expected);
        assert_eq!(
            has_pair("--permission-mode", "bypassPermissions"),
            !expected
        );
    }
}

#[test]
fn private_discussion_context_follows_claude_source_turn_without_hiding_stream() {
    let (events, mut receiver) = broadcast::channel(6);
    let handler = RuntimeWorkRpcHandler::with_event_sender("device", "unused", events);
    for private in [true, false] {
        let mut request = ExecutionRequest {
            subtask_id: if private { "private" } else { "public" }.into(),
            ..Default::default()
        };
        if private {
            request
                .extra
                .insert("conversationContext".into(), json!("private_discussion"));
        }
        for event in [
            "response.created",
            "response.output_text.delta",
            "response.completed",
        ] {
            let data = json!({"turnId":request.subtask_id,"value":"Original private transcript"});
            handler.emit_claude_runtime_event("same-task", &request, event, data.clone());
            let emitted = receiver.try_recv().unwrap();
            assert_eq!(emitted["payload"]["runtime"], "claude_code");
            assert_eq!(emitted["payload"]["taskId"], "same-task");
            assert_eq!(emitted["payload"]["subtaskId"], request.subtask_id);
            assert_eq!(emitted["payload"]["data"], data);
            if private {
                assert_eq!(
                    emitted["payload"]["conversationContext"],
                    "private_discussion"
                );
            } else {
                assert!(emitted["payload"].get("conversationContext").is_none());
            }
        }
    }
}

#[test]
fn claude_binding_requires_local_owner_and_bot() {
    let (handler, _) = super::super::tests::isolated_runtime_work_handler("bound-claude-session");
    let session = "21133dc0-f181-411a-86a8-06a4a7bd9d96";
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        "local-task".into(),
        String::new(),
        String::new(),
        "claude_code",
    );
    link.runtime_handle["executorSession"] = json!({
        "agent":"ClaudeCode", "sessionId":session, "runtimeTaskId":"local-task", "botId":"0"
    });
    handler.upsert_local_task(link);
    let mut request: ExecutionRequest = serde_json::from_value(json!({
        "task_id":"local-task",
        "bot":[{"shell_type":"ClaudeCode","id":0}],
        "bound_claude_session_id":"caller-supplied",
        "inherited_sessions":[{"agent":"ClaudeCode","sessionId":"untrusted","botId":"0"}]
    }))
    .unwrap();
    assert!(request.bound_claude_session_id.is_none());
    handler
        .bind_owned_claude_session("local-task", &mut request)
        .unwrap();
    assert_eq!(request.bound_claude_session_id.as_deref(), Some(session));
    request.new_session = true;
    handler
        .bind_owned_claude_session("local-task", &mut request)
        .unwrap();
    assert!(request.bound_claude_session_id.is_none());
    request.new_session = false;
    request.bot[0]["id"] = json!(5);
    assert!(handler
        .bind_owned_claude_session("local-task", &mut request)
        .is_err());
    assert!(request.bound_claude_session_id.is_none());
    request.bot[0]["id"] = json!(0);
    request
        .extra
        .insert("personalPipelineTurn".into(), json!(["spoofed", 0]));
    assert!(handler
        .bind_owned_claude_session("local-task", &mut request)
        .is_err());
    request.extra.remove("personalPipelineTurn");
    handler.store.update_task_metadata("local-task", |link| {
        link.runtime_handle["executorSession"]["runtimeTaskId"] = json!("other-task");
    });
    handler
        .bind_owned_claude_session("local-task", &mut request)
        .unwrap();
    assert!(request.bound_claude_session_id.is_none());
}

struct EnvGuard {
    key: &'static str,
    previous: Option<String>,
}

impl EnvGuard {
    fn set(key: &'static str, value: &str) -> Self {
        let previous = std::env::var(key).ok();
        std::env::set_var(key, value);
        Self { key, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        if let Some(previous) = &self.previous {
            std::env::set_var(self.key, previous);
        } else {
            std::env::remove_var(self.key);
        }
    }
}

#[test]
fn scheduled_cloud_selection_retains_the_catalog_identity_and_protocol() {
    assert_eq!(
        cloud_model_gateway_base_url("https://example.test/api/v1").unwrap(),
        "https://example.test/api/runtime-work/llm-responses-proxy"
    );
    let mut payload = json!({
        "modelSelection":{"modelName":"stale","modelType":"user","options":{
            "weworkCloudModelNamespace":"stale","weworkCloudModelResourceUserId":"99",
            "weworkCloudModelUpstreamApiFormat":"openai-responses"
        }},
        "executionRequest":{"model_config":{
            "base_url":"https://example.test/gateway","api_key":"test-token",
            "model_id":"claude","upstream_api_format":"anthropic-messages",
            "default_headers":{"X-Wegent-Model-Type":"public","X-Wegent-Model-Namespace":"catalog",
                "X-Wegent-Model-User-Id":"7"}
        }}
    });
    assert!(bind_scheduled_cloud_selection(
        &mut payload,
        "https://example.test/gateway",
        "other-token"
    )
    .is_err());
    bind_scheduled_cloud_selection(&mut payload, "https://example.test/gateway", "test-token")
        .unwrap();
    assert_eq!(
        payload["modelSelection"],
        json!({
            "modelName":"claude","modelType":"public","options":{
                "weworkCloudModelNamespace":"catalog","weworkCloudModelResourceUserId":"7",
                "weworkCloudModelUpstreamApiFormat":"anthropic-messages"
            }
        })
    );
}

#[test]
fn claude_cloud_route_replaces_the_compiled_codex_interface() {
    let credentials = BackendSessionCredentials::try_from(&ConnectionConfig {
        backend_url: "https://wegent.example".into(),
        auth_token: "test-token".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    })
    .unwrap();
    for (interfaces, expected_format, expected_interface, path) in [
        (
            "openai-responses",
            "openai-chat-completions",
            None,
            "chat/completions",
        ),
        (
            "openai-responses,anthropic-messages",
            "anthropic-messages",
            Some("anthropic-messages"),
            "responses",
        ),
    ] {
        let mut request = ExecutionRequest {
            model_config: json!({
                "wework_model_interface":"openai-responses",
                "default_headers":{"x-wegent-model-interface":"openai-responses"}
            }),
            extra: serde_json::Map::from_iter([(
                "modelSelection".into(),
                json!({
                    "modelName":"shared-model", "modelType":"public", "options":{
                        "weworkCloudModelNamespace":"default", "weworkCloudModelResourceUserId":"0",
                        "weworkCloudModelUpstreamApiFormat":"openai-chat-completions",
                        "weworkCloudModelInterfaces":interfaces
                    }
                }),
            )]),
            ..Default::default()
        };
        prepare_claude_cloud_model_route(&mut request, Some(&credentials)).unwrap();
        let upstream = local_model_proxy::upstream_from_model_config(&request.model_config)
            .unwrap()
            .unwrap();
        assert_eq!(upstream.api_format, expected_format);
        assert_eq!(
            request.model_config["wework_model_interface"].as_str(),
            expected_interface
        );
        let route_headers: Vec<_> = upstream
            .default_headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case("x-wegent-model-interface"))
            .map(|(_, value)| value.as_str())
            .collect();
        assert_eq!(
            route_headers,
            expected_interface.into_iter().collect::<Vec<_>>()
        );
        assert_eq!(
            upstream.resolved_request_url(),
            format!("https://wegent.example/api/runtime-work/llm-responses-proxy/{path}")
        );
    }
}

#[test]
fn cloud_model_selection_fails_closed_without_backend_token() {
    let _lock = crate::test_env::lock();
    let _backend = EnvGuard::set("WEGENT_BACKEND_URL", "https://wegent.example");
    let mut request = ExecutionRequest {
        extra: serde_json::Map::from_iter([(
            "modelSelection".to_owned(),
            json!({
                "modelName": "public-review-model",
                "modelType": "public",
                "options": {
                    "weworkCloudModelNamespace": "default",
                    "weworkCloudModelResourceUserId": "0",
                },
            }),
        )]),
        ..ExecutionRequest::default()
    };

    let error = prepare_claude_cloud_model_route(&mut request, None)
        .expect_err("cloud model must not fall back to local Claude login");

    assert_eq!(error, "Claude Code cloud model backend token is required");
    assert!(request.model_config.as_object().unwrap().is_empty());
}

#[test]
fn cloud_model_selection_rejects_invalid_resource_user_id() {
    let mut request = ExecutionRequest {
        extra: serde_json::Map::from_iter([(
            "modelSelection".to_owned(),
            json!({
                "modelName": "public-review-model",
                "modelType": "public",
                "options": {
                    "weworkCloudModelNamespace": "default",
                    "weworkCloudModelResourceUserId": "-1",
                },
            }),
        )]),
        ..ExecutionRequest::default()
    };
    let backend_credentials = BackendSessionCredentials {
        backend_url: "https://wegent.example".to_owned(),
        session_token: "backend-token".to_owned(),
    };

    let error =
        prepare_claude_cloud_model_route(&mut request, Some(&backend_credentials)).unwrap_err();

    assert_eq!(
        error,
        "Claude Code cloud model resource user ID must be a non-negative integer"
    );
}

#[test]
fn protected_model_route_uses_only_backend_selected_endpoints_and_credentials() {
    let mut request = ExecutionRequest {
        model_config: json!({
            "responses_url":"https://unexpected.example/responses",
            "proxy_url":"https://unexpected.example/proxy",
            "default_headers":{"X-Untrusted":"synthetic"}
        }),
        extra: serde_json::Map::from_iter([(
            "modelSelection".into(),
            json!({
                "modelName":"protected-model","modelType":"public","options":{
                    "weworkCloudModelNamespace":"default",
                    "weworkCloudModelResourceUserId":"0",
                }
            }),
        )]),
        ..Default::default()
    };
    let credentials = BackendSessionCredentials {
        backend_url: "https://backend.example".into(),
        session_token: "synthetic-backend-token".into(),
    };
    prepare_protected_claude_model_route(&mut request, Some(&credentials)).unwrap();
    assert_eq!(request.model_config["model_id"], "protected-model");
    assert_eq!(request.model_config["api_key"], "synthetic-backend-token");
    assert!(request.model_config["base_url"]
        .as_str()
        .unwrap()
        .starts_with("https://backend.example/"));
    assert!(request.model_config.get("responses_url").is_none());
    assert!(request.model_config.get("proxy_url").is_none());
    assert!(request.model_config["default_headers"]
        .get("X-Untrusted")
        .is_none());
}

#[test]
fn restored_claude_stand_in_cloud_session_preserves_saved_proxy_for_harness_route() {
    let connection = ConnectionConfig {
        backend_url: "https://wegent.example".to_owned(),
        auth_token: "active-session".to_owned(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    let handler = RuntimeWorkRpcHandler::new("mac", "unused")
        .with_backend_connection(Arc::new(Mutex::new(Some(connection.clone()))));
    let original = ExecutionRequest {
        task_id: "stand-in-chat-7-primary".to_owned(),
        bot: json!([{"id": 1, "shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "claude-cloud-model",
            "wework_model_kind": "cloud",
            "api_format": "responses",
            "protocol": "openai-responses",
            "upstream_api_format": "openai-responses",
            "base_url": "https://wegent.example/api/runtime-work/llm-responses-proxy",
            "api_key": "previous-session",
            "default_headers": {"Authorization": "private"},
            "proxy": {"url": "http://127.0.0.1:7890"},
            "runtime_config": {"codex": {"use_proxy": true, "proxy_configured": true}},
        }),
        extra: serde_json::Map::from_iter([
            (
                "origin".to_owned(),
                json!({"type": "stand_in_identity", "userId": 7}),
            ),
            ("user_id".to_owned(), json!(7)),
            (
                "modelSelection".to_owned(),
                json!({
                    "modelName": "claude-cloud-model",
                    "modelType": "group",
                    "options": {
                        "weworkCloudModelNamespace": "team",
                        "weworkCloudModelResourceUserId": "23",
                    },
                }),
            ),
        ]),
        ..ExecutionRequest::default()
    };

    let mut handle = json!({});
    store_runtime_execution_request(&mut handle, &original);
    let mut restored = execution_request(&handle).unwrap();
    restored.task_id = original.task_id.clone();

    handler.apply_backend_connection(&mut restored);
    assert_eq!(
        restored.model_config["proxy"]["url"],
        "http://127.0.0.1:7890"
    );

    let backend_credentials = BackendSessionCredentials::try_from(&connection).unwrap();
    prepare_claude_cloud_model_route(&mut restored, Some(&backend_credentials)).unwrap();
    let upstream = local_model_proxy::upstream_from_model_config(&restored.model_config)
        .unwrap()
        .expect("Claude cloud route should produce a local harness upstream");

    assert_eq!(
        upstream.base_url,
        "https://wegent.example/api/runtime-work/llm-responses-proxy"
    );
    assert_eq!(upstream.api_key, "active-session");
    assert_eq!(upstream.proxy_url.as_deref(), Some("http://127.0.0.1:7890"));
    assert!(upstream
        .default_headers
        .iter()
        .any(|(key, value)| key == "X-Wegent-Model-Type" && value == "group"));
    assert!(upstream.default_headers.iter().any(|(key, value)| key
        == "X-Wegent-Upstream-Header-wecode-executor"
        && value == "claudecode"));
}

#[test]
fn local_harness_route_overrides_claude_provider_and_login_environment() {
    let mut model_config = serde_json::Map::from_iter([(
        "env".to_owned(),
        json!({
            "HTTPS_PROXY": "http://proxy.example",
            "ANTHROPIC_API_KEY": "stale-token",
        }),
    )]);
    let proxy_url = "http://127.0.0.1:19090/v1/harness-router/token";

    apply_claude_proxy_environment(&mut model_config, proxy_url);

    assert_eq!(model_config["env"]["HTTPS_PROXY"], "http://proxy.example");
    assert_eq!(model_config["env"]["ANTHROPIC_BASE_URL"], proxy_url);
    assert_eq!(
        model_config["env"]["ANTHROPIC_API_KEY"],
        local_model_proxy::API_KEY
    );
    assert_eq!(
        model_config["env"]["ANTHROPIC_AUTH_TOKEN"],
        local_model_proxy::API_KEY
    );
    assert_eq!(model_config["env"]["CLAUDE_CODE_USE_BEDROCK"], "0");
    assert_eq!(model_config["env"]["CLAUDE_CODE_USE_FOUNDRY"], "0");
    assert_eq!(model_config["env"]["CLAUDE_CODE_USE_VERTEX"], "0");

    let request = ExecutionRequest {
        bot: json!([{
            "shell_type": "ClaudeCode",
            "agent_config": {
                "env": {
                    "ANTHROPIC_API_KEY": "local-api-key",
                    "ANTHROPIC_AUTH_TOKEN": "local-auth-token",
                    "ANTHROPIC_BASE_URL": "https://local-claude.invalid",
                    "CLAUDE_CODE_USE_BEDROCK": "1",
                    "CLAUDE_CODE_USE_FOUNDRY": "1",
                    "CLAUDE_CODE_USE_VERTEX": "1",
                },
            },
        }]),
        model_config: Value::Object(model_config),
        ..ExecutionRequest::default()
    };
    let command = crate::agents::build_claude_command(&request, "claude");

    assert_eq!(command.envs()["ANTHROPIC_BASE_URL"], proxy_url);
    assert_eq!(
        command.envs()["ANTHROPIC_API_KEY"],
        local_model_proxy::API_KEY
    );
    assert_eq!(
        command.envs()["ANTHROPIC_AUTH_TOKEN"],
        local_model_proxy::API_KEY
    );
    assert_eq!(command.envs()["CLAUDE_CODE_USE_BEDROCK"], "0");
    assert_eq!(command.envs()["CLAUDE_CODE_USE_FOUNDRY"], "0");
    assert_eq!(command.envs()["CLAUDE_CODE_USE_VERTEX"], "0");
}

fn block_created_event(id: &str) -> EventEnvelope {
    EventEnvelope {
        event_type: "response.block.created".to_owned(),
        task_id: "task-1".to_owned(),
        subtask_id: "turn-1".to_owned(),
        data: json!({
            "block": {
                "id": id,
                "type": "text",
            },
        }),
        message_id: None,
        executor_name: None,
        executor_namespace: None,
        validation_id: None,
        execution_attempt_id: None,
    }
}

fn isolated_handler() -> (tempfile::TempDir, RuntimeWorkRpcHandler) {
    let directory = tempfile::tempdir().expect("temporary runtime work directory");
    let mut handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
    handler.store = RuntimeWorkStore::new(directory.path().join("index.json"));
    (directory, handler)
}

#[test]
fn claude_transcript_merges_streamed_block_updates() {
    let mut transcript = TurnTranscript::default();
    transcript.record(&EventEnvelope {
        event_type: "response.block.created".to_owned(),
        task_id: "task-1".to_owned(),
        subtask_id: "turn-1".to_owned(),
        data: json!({
            "block": {
                "id": "block-1",
                "type": "tool",
                "status": "running",
            },
        }),
        message_id: None,
        executor_name: None,
        executor_namespace: None,
        validation_id: None,
        execution_attempt_id: None,
    });
    transcript.record(&EventEnvelope {
        event_type: "response.block.updated".to_owned(),
        task_id: "task-1".to_owned(),
        subtask_id: "turn-1".to_owned(),
        data: json!({
            "block_id": "block-1",
            "updates": {
                "status": "completed",
                "output": "done",
            },
        }),
        message_id: None,
        executor_name: None,
        executor_namespace: None,
        validation_id: None,
        execution_attempt_id: None,
    });

    assert_eq!(
        transcript.blocks(),
        vec![json!({
            "id": "block-1",
            "type": "tool",
            "status": "completed",
            "output": "done",
        })]
    );
}

#[tokio::test]
async fn claude_runtime_events_include_monotonic_event_sequence() {
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(4);
    let handler = RuntimeWorkRpcHandler::with_event_sender("device-1", "/bin/false", event_tx);
    let request = ExecutionRequest {
        task_id: "task-1".to_owned(),
        subtask_id: "turn-1".to_owned(),
        ..ExecutionRequest::default()
    };

    handler.emit_claude_runtime_event("task-1", &request, "response.created", json!({}));
    handler.emit_claude_runtime_event("task-1", &request, "error", json!({"message": "failed"}));

    let first = event_rx.recv().await.expect("first Claude runtime event");
    let second = event_rx.recv().await.expect("second Claude runtime event");
    let first_sequence = first["payload"]["eventSeq"]
        .as_u64()
        .expect("first event sequence");
    let second_sequence = second["payload"]["eventSeq"]
        .as_u64()
        .expect("second event sequence");

    assert!(first_sequence > 0);
    assert!(second_sequence > first_sequence);
    assert_eq!(first["payload"]["runtime"], "claude_code");
    assert_eq!(second["payload"]["runtime"], "claude_code");
}

#[tokio::test]
async fn shell_event_sink_keeps_only_current_usage_and_cancellation_after_stop() {
    let directory = tempfile::tempdir().expect("temporary runtime work directory");
    let (event_tx, mut event_rx) = tokio::sync::broadcast::channel(4);
    let mut handler = RuntimeWorkRpcHandler::with_event_sender("device-1", "/bin/false", event_tx);
    handler.store = RuntimeWorkStore::new(directory.path().join("index.json"));
    let (cancel_tx, _cancel_rx) = oneshot::channel();
    let (_stopped_tx, stopped_rx) = oneshot::channel();
    let execution_id =
        handler.start_local_task_execution("task-1".to_owned(), cancel_tx, stopped_rx);
    let transcript = Arc::new(Mutex::new(TurnTranscript::default()));
    let sink = ShellRuntimeEventSink {
        runtime: "claude_code",
        handler: handler.clone(),
        local_task_id: "task-1".to_owned(),
        execution_id,
        request: ExecutionRequest {
            task_id: "task-1".to_owned(),
            subtask_id: "turn-1".to_owned(),
            ..ExecutionRequest::default()
        },
        transcript: Arc::clone(&transcript),
        requires_task_link: false,
        permission_revision: Some(uuid::Uuid::nil()),
    };

    sink.send(block_created_event("before-cancel"))
        .await
        .expect("active event should be accepted");
    event_rx
        .recv()
        .await
        .expect("active event should be emitted");

    {
        let mut active = handler
            .active_local_executions
            .lock()
            .expect("active local execution map lock");
        let control = active.get_mut("task-1").expect("active Claude turn");
        control.stop_requested = true;
    }
    sink.send(block_created_event("after-cancel"))
        .await
        .expect("late event should be ignored without failing the runtime");

    assert!(matches!(event_rx.try_recv(), Err(TryRecvError::Empty)));
    let builder = ResponsesEventBuilder::new("task-1", "turn-1", "");
    let usage = || {
        builder.envelope(
            "thread/tokenUsage/updated",
            json!({"tokenUsage":{"totalTokens":42}}),
        )
    };
    sink.send(usage()).await.unwrap();
    assert_eq!(
        event_rx.try_recv().unwrap()["payload"]["data"]["tokenUsage"]["totalTokens"],
        42
    );
    let (cancel_tx, _) = oneshot::channel();
    let (_, stopped_rx) = oneshot::channel();
    handler.start_local_task_execution("task-1".to_owned(), cancel_tx, stopped_rx);
    sink.send(usage()).await.unwrap();
    assert!(matches!(event_rx.try_recv(), Err(TryRecvError::Empty)));
    assert_eq!(
        transcript
            .lock()
            .expect("Claude transcript lock")
            .blocks()
            .iter()
            .map(|block| block["id"].as_str())
            .collect::<Vec<_>>(),
        vec![Some("before-cancel")]
    );
}

const CLAUDE_TASK: &str = "claude-task-1";
const OBJECTIVE: &str = "all focused tests pass";

fn open_goal_handler(dir: &tempfile::TempDir) -> RuntimeWorkRpcHandler {
    let handler =
        super::super::tests::isolated_runtime_work_handler_for_device(dir.path(), "device-1");
    handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
    handler
}

fn goal_fixture(sqlite: bool) -> (tempfile::TempDir, RuntimeWorkRpcHandler) {
    let directory = tempfile::tempdir().unwrap();
    let mut handler = open_goal_handler(&directory);
    if sqlite {
        handler.store = RuntimeWorkStore::open_device(
            directory.path().join("index.json"),
            &directory.path().join("tasks.sqlite"),
            true,
        );
    }
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        CLAUDE_TASK.into(),
        directory.path().display().to_string(),
        "Goal task".into(),
        "claude_code",
    );
    link.status = "done".into();
    handler.upsert_local_task(link);
    (directory, handler)
}

async fn queue_input(
    handler: &RuntimeWorkRpcHandler,
    turn: &str,
    client: Option<&str>,
    budget: Option<u64>,
) {
    let mut payload = json!({
        "taskId":CLAUDE_TASK, "message":turn, "queueIfBusy":true,
        "executionRequest":{"prompt":turn, "task_id":CLAUDE_TASK, "subtask_id":turn}
    });
    if let Some(client) = client {
        payload["clientUserMessageId"] = json!(client);
    }
    if let Some(budget) = budget {
        payload["initialGoal"] =
            json!({"objective":OBJECTIVE,"status":"active","tokenBudget":budget});
    }
    let receipt = handler
        .dispatch("runtime.tasks.send", payload)
        .await
        .unwrap();
    assert_eq!(receipt["status"], "queued", "{receipt}");
}

async fn finish_queued_input(handler: &RuntimeWorkRpcHandler, turn: &str, prompt: &str) -> Value {
    let mut queued = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .queued_turns
        .pop_front()
        .unwrap();
    assert_eq!(queued.runtime, "claude_code");
    assert_eq!(queued.request.subtask_id, turn);
    assert_eq!(queued.request.prompt, prompt);
    if prompt.is_empty() {
        assert_eq!(queued.request.extra[RESUME_GOAL_ONLY_MARKER], true);
    }
    crate::runtime_work::api_context::inject_current_session(
        &mut queued.request,
        &handler.device_id,
        CLAUDE_TASK,
    );
    settle_claude_turn(
        handler,
        CLAUDE_TASK,
        &queued.request,
        ExecutionOutcome::Completed {
            content: format!("answer {turn}"),
        },
    )
    .await;
    let mut response = handler
        .dispatch("runtime.tasks.get", json!({"taskId":CLAUDE_TASK}))
        .await
        .unwrap();
    response["task"].take()
}

#[tokio::test]
async fn claude_goal_uses_native_print_mode_command_and_persists_state() {
    let (_dir, handler) = goal_fixture(true);
    for (goal, followup, early) in [("first", "follow-up", false), ("next", "last", true)] {
        queue_input(&handler, goal, early.then_some(goal), Some(500)).await;
        let stored = handler.local_task_link(CLAUDE_TASK).unwrap();
        assert_eq!(stored.goal_status.as_deref(), Some("active"));
        assert_eq!(stored.goal_execution_status.as_deref(), Some("running"));
        assert_eq!(stored.runtime_handle["goal"]["objective"], OBJECTIVE);
        if early {
            queue_input(&handler, followup, Some(followup), None).await;
            let saved = turns::read_runtime_turn_state(&handler.turn_queue_path).unwrap();
            assert_eq!(
                saved.active_goal_turns[CLAUDE_TASK].request.subtask_id,
                goal
            );
            assert_eq!(
                saved.queued_turns.back().unwrap().request.subtask_id,
                followup
            );
        }
        let result = finish_queued_input(&handler, goal, "/goal all focused tests pass").await;
        assert_eq!(result["goalStatus"], "complete");
        assert_eq!(result["goalExecutionStatus"], Value::Null);
        assert!(!handler
            .active_goal_turns
            .lock()
            .unwrap()
            .contains_key(CLAUDE_TASK));
        if !early {
            assert_eq!(result["status"], "done");
            queue_input(&handler, followup, Some(followup), None).await;
        }
        let result = finish_queued_input(&handler, followup, followup).await;
        assert_eq!(result["status"], "done");
        assert_eq!(result["goalStatus"], "complete");
        assert_eq!(result["goalExecutionStatus"], Value::Null);
    }
}

#[test]
fn failed_claude_goal_handoff_waits_for_explicit_retry_after_restart() {
    crate::test_env::run_with_executor_home(async {
        let (dir, handler) = goal_fixture(true);
        handler.store.update_task(CLAUDE_TASK, |link| {
            link.runtime = "acp".into();
            link.runtime_handle = json!({
                "providerInstanceId":"draft", "providerRevision":"v1",
                "executorSession":{"sessionId":"draft"},
                "messages":[{"id":"start","role":"user","turnId":"first","content":"Write a draft"}]
            });
        });
        let goal = json!({"objective":OBJECTIVE, "status":"active","tokenBudget":500});
        let send = json!({
            "address":{"deviceId":"device-1","runtime":"acp"},
            "handoffTaskId":CLAUDE_TASK,"handoffTarget":{"runtime":"claude_code"},
            "initialGoal":goal,"clientUserMessageId":"review","message":OBJECTIVE,
            "executionRequest":{"task_id":CLAUDE_TASK,"subtask_id":"review","prompt":OBJECTIVE,"new_session":true}
        });
        let receipt = handler
            .handle_app_runtime_rpc(
                json!({"method":"runtime.tasks.send","payload":send}),
                LocalEndpointRole::Owner,
            )
            .await
            .unwrap();
        assert_eq!(receipt["status"], "queued");
        let (before, remaining, turn) = {
            let mut scheduler = handler.turn_scheduler.lock().unwrap();
            let before = scheduler.clone();
            let turn = scheduler.force_start(CLAUDE_TASK).unwrap();
            (before, scheduler.queued_turns.snapshot(), turn)
        };
        handler
            .commit_reserved_turns(before, remaining, std::slice::from_ref(&turn))
            .await
            .unwrap();
        let mut request = turn.request;
        crate::runtime_work::api_context::inject_current_session(
            &mut request,
            &handler.device_id,
            CLAUDE_TASK,
        );
        let request = &request;
        let (segment, _) = providers::handoff_launch(request).unwrap();
        assert!(handler.claude_goal_for_turn(CLAUDE_TASK, request).is_some());
        let failure = || ExecutionOutcome::Failed {
            message: "Rejected".into(),
        };
        let mut stale = request.clone();
        stale
            .extra
            .insert("handoffLaunchToken".into(), json!("expired"));
        settle_claude_turn(&handler, CLAUDE_TASK, &stale, failure()).await;
        assert_eq!(
            handler.get_task(&json!({"taskId":CLAUDE_TASK})).unwrap()["task"]
                ["goalExecutionStatus"],
            "running"
        );
        assert!(handler.claude_goal_for_turn(CLAUDE_TASK, request).is_some());
        settle_claude_turn(&handler, CLAUDE_TASK, request, failure()).await;
        assert!(handler.claude_goal_for_turn(CLAUDE_TASK, request).is_none());
        let check = |handler: &RuntimeWorkRpcHandler| {
            let result = handler.get_task(&json!({"taskId":CLAUDE_TASK})).unwrap();
            let task = &result["task"];
            assert_eq!(task["status"], "failed");
            assert_eq!(task["running"], false);
            assert_eq!(task["goalStatus"], "active");
            assert_eq!(task["goalExecutionStatus"], "needsAttention");
            assert_eq!(
                handler
                    .store
                    .handoff_retry_input(CLAUDE_TASK, segment)
                    .unwrap()["initialGoal"],
                goal
            );
        };
        check(&handler);
        let resources = RuntimeWorkResources {
            store: RuntimeWorkStore::open_device(
                dir.path().join("index.json"),
                &dir.path().join("tasks.sqlite"),
                false,
            ),
            turn_queue_path: handler.turn_queue_path.as_ref().clone(),
            runtime_settings: RuntimeSettings::uniform(0),
            ..RuntimeWorkResources::from_env("device-1", "/bin/false")
        };
        drop(handler);
        let restarted = RuntimeWorkRpcHandler::from_resources(
            resources,
            None,
            Arc::new(Mutex::new(None)),
            None,
        );
        check(&restarted);
        assert!(!restarted.is_queued_local_task(CLAUDE_TASK));
        let retry = restarted.handle_app_runtime_rpc(json!({
            "method":"runtime.tasks.handoff.retry","payload":{
                "taskId":CLAUDE_TASK,"segmentId":segment,"expectedFirstTurnId":request.subtask_id
            }
        }), LocalEndpointRole::Owner).await.unwrap();
        assert_eq!(retry["status"], "queued");
        let replacement = {
            let scheduler = restarted.turn_scheduler.lock().unwrap();
            assert_eq!(scheduler.queued_turns.len(), 1);
            scheduler.queued_turns[0].request.clone()
        };
        assert_ne!(replacement.subtask_id, request.subtask_id);
        assert_eq!(replacement.prompt, format!("/goal {OBJECTIVE}"));
        let claim = restarted
            .claude_goal_for_turn(CLAUDE_TASK, &replacement)
            .unwrap();
        assert_eq!(claim.identity["objective"], goal["objective"]);
        assert_eq!(claim.identity["tokenBudget"], goal["tokenBudget"]);
    });
}

async fn finish_replacement(handler: &RuntimeWorkRpcHandler, original: &str) -> Value {
    let replacement = handler.active_goal_turns.lock().unwrap()[CLAUDE_TASK]
        .request
        .subtask_id
        .clone();
    assert!(!replacement.is_empty());
    assert_ne!(replacement, original);
    let done = finish_queued_input(handler, &replacement, "/goal all focused tests pass").await;
    let link = handler.local_task_link(CLAUDE_TASK).unwrap();
    let messages = link.runtime_handle["messages"].as_array().unwrap();
    for turn in [original, replacement.as_str()] {
        for role in ["user", "assistant"] {
            assert_eq!(
                messages
                    .iter()
                    .filter(|m| m["role"] == role && m["turnId"] == turn)
                    .count(),
                1
            );
        }
    }
    done
}

#[tokio::test]
async fn failed_claude_goal_keeps_a_replacement_admitted_during_the_turn() {
    let (_dir, handler) = goal_fixture(true);
    queue_input(&handler, "old", Some("older"), Some(500)).await;
    let turn = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .queued_turns
        .pop_front()
        .unwrap();
    let sink = start_claude_turn(&handler, CLAUDE_TASK, &turn.request);
    assert!(sink.transcript.lock().unwrap().launched_goal.is_some());
    queue_input(&handler, "new", Some("newer"), Some(500)).await;
    settle_claude_sink(
        &sink,
        ExecutionOutcome::Failed {
            message: "Rejected".into(),
        },
    )
    .await;
    let task = handler.get_task(&json!({"taskId":CLAUDE_TASK})).unwrap();
    assert_eq!(task["task"]["goalExecutionStatus"], "running");
    let done = finish_replacement(&handler, "old").await;
    assert_eq!(done["goalStatus"], "complete");
    assert_eq!(done["goalExecutionStatus"], Value::Null);
}

#[tokio::test]
async fn earlier_claude_goal_cannot_settle_a_replacement_with_the_same_objective() {
    for queued in [false, true] {
        let (_dir, handler) = goal_fixture(true);
        queue_input(&handler, "same", Some("older"), Some(500)).await;
        if queued {
            queue_input(&handler, "same", Some("newer"), Some(1000)).await;
        } else {
            handler.dispatch("runtime.tasks.goal.set", json!({
                "taskId":CLAUDE_TASK, "objective":OBJECTIVE,"status":"active","tokenBudget":1000
            })).await.unwrap();
        }
        let result = finish_queued_input(&handler, "same", "/goal all focused tests pass").await;
        assert_eq!(result["goalStatus"], "active");
        assert_eq!(
            handler.local_task_link(CLAUDE_TASK).unwrap().runtime_handle["goal"]["tokenBudget"],
            1000
        );
        if queued {
            assert_eq!(result["goalExecutionStatus"], "running");
            let done = finish_replacement(&handler, "same").await;
            assert_eq!(done["goalStatus"], "complete");
            assert_eq!(done["goalExecutionStatus"], Value::Null);
        } else {
            assert_eq!(result["goalExecutionStatus"], Value::Null);
        }
        assert!(!handler
            .active_goal_turns
            .lock()
            .unwrap()
            .contains_key(CLAUDE_TASK));
    }
}

#[tokio::test]
async fn interrupted_claude_goal_settles_without_resending_the_command() {
    for replacement in [false, true] {
        let (directory, handler) = goal_fixture(false);
        queue_input(&handler, "review", Some("review"), Some(500)).await;
        let (before, remaining, started) = {
            let mut scheduler = handler.turn_scheduler.lock().unwrap();
            let before = scheduler.clone();
            let started = scheduler.force_start(CLAUDE_TASK).unwrap();
            (before, scheduler.queued_turns.snapshot(), started)
        };
        handler
            .commit_reserved_turns(before, remaining, &[started])
            .await
            .unwrap();
        drop(handler);
        let restarted = open_goal_handler(&directory);
        if replacement {
            queue_input(&restarted, "review", Some("another"), Some(1000)).await;
        }
        let mut result = finish_queued_input(&restarted, "review", "").await;
        if replacement {
            assert_eq!(result["goalStatus"], "active");
            result = finish_replacement(&restarted, "review").await;
        }
        assert_eq!(result["goalStatus"], "complete");
        assert_eq!(result["goalExecutionStatus"], Value::Null);
        assert!(!restarted
            .active_goal_turns
            .lock()
            .unwrap()
            .contains_key(CLAUDE_TASK));
    }
}

#[tokio::test]
async fn restored_claude_goal_keeps_a_follow_up_from_an_older_executor_separate() {
    let (directory, handler) = goal_fixture(false);
    queue_input(&handler, "goal", Some("goal"), Some(500)).await;
    queue_input(&handler, "later", Some("later"), None).await;
    // Older executors also registered the ordinary queued input as Goal recovery.
    let saved = turns::read_runtime_turn_state(&handler.turn_queue_path).unwrap();
    let later = saved.queued_turns.back().unwrap().clone();
    assert!(!is_claude_goal_invocation(&later.request));
    turns::write_runtime_turn_state(
        &handler.turn_queue_path,
        &saved.queued_turns,
        &HashMap::from([(CLAUDE_TASK.into(), later)]),
        &saved.commands,
    )
    .unwrap();
    drop(handler);
    let restarted = open_goal_handler(&directory);
    let result = finish_queued_input(&restarted, "goal", "/goal all focused tests pass").await;
    assert_eq!(result["goalStatus"], "complete");
    let done = finish_queued_input(&restarted, "later", "later").await;
    assert_eq!(done["status"], "done");
    assert_eq!(done["goalExecutionStatus"], Value::Null);
    assert!(!restarted
        .active_goal_turns
        .lock()
        .unwrap()
        .contains_key(CLAUDE_TASK));
}

#[test]
fn claude_stand_in_policy_update_preserves_goal_and_slash_commands() {
    let (_directory, handler) = isolated_handler();
    handler.upsert_local_task(RuntimeTaskLink::new_pending_with_runtime(
        "claude-goal-policy".to_owned(),
        "/tmp/project".to_owned(),
        "Goal task".to_owned(),
        "claude_code",
    ));
    let mut goal_request = ExecutionRequest {
        prompt: Value::String("original visible message".to_owned()),
        system_prompt: "Base instructions".to_owned(),
        ..ExecutionRequest::default()
    };
    handler.prepare_claude_goal(
        "claude-goal-policy",
        &mut goal_request,
        &json!({
            "initialGoal": {
                "objective": "keep slash command at index 0",
                "status": "active",
            },
        }),
    );
    goal_request.extra.insert(
        "additionalContext".to_owned(),
        json!({
            "wework.stand-in.policy-update": {
                "value": "Updated assistant rules v2."
            }
        }),
    );

    assert!(!apply_claude_stand_in_policy_update(&mut goal_request));
    assert_eq!(
        goal_request.prompt,
        json!("/goal keep slash command at index 0")
    );
    assert!(goal_request
        .system_prompt
        .contains("Updated assistant rules v2."));

    let mut regular_request = ExecutionRequest {
        prompt: Value::String("normal follow-up message".to_owned()),
        system_prompt: "Base instructions".to_owned(),
        ..ExecutionRequest::default()
    };
    regular_request.extra.insert(
        "additionalContext".to_owned(),
        json!({
            "wework.stand-in.policy-update": {
                "value": "Updated assistant rules v2."
            }
        }),
    );

    assert!(apply_claude_stand_in_policy_update(&mut regular_request));
    assert_eq!(
        regular_request.prompt,
        json!("[System policy update]\nUpdated assistant rules v2.\n\nnormal follow-up message")
    );
    assert!(regular_request
        .system_prompt
        .contains("Updated assistant rules v2."));
}

#[test]
fn claude_goal_status_update_preserves_objective() {
    let (_directory, handler) = isolated_handler();
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        "claude-task-1".to_owned(),
        "/tmp/project".to_owned(),
        "Goal task".to_owned(),
        "claude_code",
    );
    link.runtime_handle["goal"] = claude_goal_value(
        "claude-task-1",
        &json!({"status": "active"}),
        Some("finish the migration".to_owned()),
    );
    // A task removed before publication cannot acknowledge a goal update.
    assert_eq!(
        handler
            .set_claude_goal(&link, &json!({"status":"paused"}))
            .unwrap_err()
            .code,
        "goal_save_failed"
    );
    handler.upsert_local_task(link.clone());

    let updated = handler
        .set_claude_goal(&link, &json!({"status": "paused"}))
        .unwrap();

    assert_eq!(updated["objective"], "finish the migration");
    assert_eq!(updated["status"], "paused");
    let stored = handler
        .local_task_link("claude-task-1")
        .expect("stored Claude task");
    assert_eq!(stored.goal_status.as_deref(), Some("paused"));
}

#[tokio::test]
async fn claude_completed_and_follow_up_turns_survive_store_restart() {
    let (directory, mut handler) = isolated_handler();
    handler.upsert_local_task(RuntimeTaskLink::new_pending_with_runtime(
        "claude-1".into(),
        "/tmp/project".into(),
        "Task".into(),
        "claude_code",
    ));
    for (turn, outcome) in [
        (
            "first",
            ExecutionOutcome::Completed {
                content: "answer first".into(),
            },
        ),
        (
            "second",
            ExecutionOutcome::Cancelled {
                message: "Stopped".into(),
            },
        ),
    ] {
        let request = ExecutionRequest {
            task_id: "claude-1".into(),
            subtask_id: turn.into(),
            ..Default::default()
        };
        handler.record_shell_user_message("claude-1", "/tmp/project", &request,
            &json!({"message": format!("request {turn}"), "clientUserMessageId": format!("user-{turn}")}), None);
        let settlement = TurnSettlement::from_outcome(Ok(&outcome)).unwrap();
        handler.store.update_task_with_transcript("claude-1", |link| {
            assert!(settlement.project_assistant_message(link, &request,
                vec![json!({"id": format!("tool-{turn}"), "type":"tool", "tool_name":"pwd", "tool_output":"/tmp/project", "status":"done"})]).is_none());
        });
    }
    handler.store = RuntimeWorkStore::new(directory.path().join("index.json"));
    let response = handler
        .transcript(json!({"taskId":"claude-1"}))
        .await
        .unwrap();
    assert_eq!(response["running"], false);
    assert_eq!(response["historyUnavailable"], false);
    assert_eq!(response["messages"].as_array().unwrap().len(), 4);
    let messages = response["messages"].as_array().unwrap();
    assert_eq!(messages[0]["role"], "user");
    assert_eq!(messages[0]["turnId"], "first");
    assert_eq!(messages[1]["turnId"], messages[0]["turnId"]);
    assert_eq!(messages[2]["role"], "user");
    assert_eq!(messages[2]["turnId"], "second");
    assert_eq!(messages[3]["turnId"], messages[2]["turnId"]);
    let turns = response["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0]["id"], "first");
    assert_eq!(turns[0]["status"], "done");
    assert_eq!(turns[1]["id"], "second");
    assert_eq!(turns[1]["status"], "cancelled");
    assert_eq!(
        handler.local_task_link("claude-1").unwrap().status,
        "cancelled"
    );
    assert!(response["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["blocks"][0]["tool_output"] == "/tmp/project"));
}

#[cfg(unix)]
#[tokio::test]
async fn claude_launch_and_live_approval_reject_stale_permission_versions() {
    use crate::protocol::{StandInPermissionMode, StandInTaskPermissions};
    use crate::runtime_work::stand_in_task_permissions::save_task_permissions;
    use wegent_claude_harness::permission::ToolApproval;

    let root = tempfile::tempdir().unwrap();
    let (event_tx, mut events) = broadcast::channel(16);
    let mut handler = RuntimeWorkRpcHandler::with_event_sender("device", "unused", event_tx);
    handler.store = RuntimeWorkStore::new(root.path().join("index.json"));
    let mut task = RuntimeTaskLink::new_pending_with_runtime(
        "delegation".into(),
        "".into(),
        "Delegation".into(),
        "claude_code",
    );
    task.runtime_handle = json!({
        "origin": {
            "type":"stand_in_task", "initiatedBy":"stand_in", "deviceId":"device",
            "userId":7, "sourceTaskId":"parent"
        },
        "executionRequest": {
            "user_id":7, "standInDelegation":{"userId":7,"sourceTaskId":"parent"}
        },
        "taskPermissions":{"permissionMode":"read-only"},
    });
    handler.store.upsert_task(task);
    let (cancel, _cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let execution = handler.start_local_task_execution("delegation".into(), cancel, stop);
    let sink = ShellRuntimeEventSink::new(
        handler.clone(),
        "claude_code",
        "delegation".into(),
        execution,
        ExecutionRequest {
            stand_in_task_permissions: Some(StandInTaskPermissions::default()),
            ..Default::default()
        },
    );
    let mut allowed = tokio::process::Command::new("/usr/bin/true");
    let mut child = sink.spawn(&mut allowed).await.unwrap();
    assert!(child.wait().await.unwrap().success());

    let decision = sink.decide(
        "stale-approval".into(),
        "Write".into(),
        json!({"path":"synthetic.txt"}),
    );
    tokio::pin!(decision);
    let approval = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            tokio::select! {
                _ = &mut decision => panic!("The tool must wait for user approval"),
                event = events.recv() => {
                    let event = event.unwrap();
                    let item = &event["payload"]["data"]["block"]["render_payload"];
                    if item["requestId"] == "stale-approval" {
                        break item.clone();
                    }
                }
            }
        }
    })
    .await
    .expect("The Claude permission request must be displayed before revocation");

    let marker = root.path().join("unexpected-launch");
    let mut command = tokio::process::Command::new("/usr/bin/touch");
    command.arg(&marker);
    let gate = handler.task_send_gate("delegation");
    let guard = gate.lock().await;
    let launch = sink.spawn(&mut command);
    tokio::pin!(launch);
    tokio::select! {
        biased;
        _ = &mut launch => panic!("Claude launch ignored pending permission changes"),
        _ = std::future::ready(()) => {}
    }
    handler.store.update_task("delegation", |link| {
        save_task_permissions(
            link,
            StandInTaskPermissions {
                permission_mode: StandInPermissionMode::WorkspaceWrite,
                ..Default::default()
            },
            uuid::Uuid::new_v4(),
        );
    });
    handler.store.update_task("delegation", |link| {
        save_task_permissions(
            link,
            StandInTaskPermissions::default(),
            uuid::Uuid::new_v4(),
        );
    });
    drop(guard);
    let response = json!({
        "requestId":approval["requestId"],
        "interactionScope":approval["interactionScope"],
        "answers":{"__mcp_approval":{"answers":["Allow"]}}
    });
    assert_eq!(
        handler
            .respond_to_shell_approval("delegation", &response, true, None)
            .unwrap()["accepted"],
        false,
    );
    assert!(!tokio::time::timeout(Duration::from_secs(1), &mut decision)
        .await
        .expect("A stale approval must release the waiting provider request"));
    assert!(sink
        .transcript
        .lock()
        .unwrap()
        .blocks()
        .iter()
        .any(|block| {
            block["render_payload"]["requestId"] == "stale-approval"
                && block["render_payload"]["interactionStatus"] == "cancelled"
        }));
    assert_eq!(
        launch.await.err().unwrap().kind(),
        std::io::ErrorKind::PermissionDenied
    );
    assert!(!marker.exists());

    let (cancel, _cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let execution = handler.start_local_task_execution("legacy".into(), cancel, stop);
    let mut legacy = ShellRuntimeEventSink::new(
        handler.clone(),
        "claude_code",
        "legacy".into(),
        execution,
        ExecutionRequest::default(),
    );
    let mut command = tokio::process::Command::new("/usr/bin/true");
    let mut child = legacy.spawn(&mut command).await.unwrap();
    assert!(child.wait().await.unwrap().success());
    legacy.requires_task_link = true;
    assert_eq!(
        legacy.spawn(&mut command).await.err().unwrap().kind(),
        std::io::ErrorKind::PermissionDenied,
    );
}

#[tokio::test(start_paused = true)]
async fn personal_scoped_approval_keeps_unverified_input_local_after_restart() {
    use wegent_claude_harness::permission::ToolApproval;
    let account_a = "a".repeat(64);
    let account_b = "b".repeat(64);
    for (runtime, scope, receipt_expected) in [
        ("acp", Some(account_a.as_str()), true),
        ("claude_code", Some(account_a.as_str()), true),
        ("acp", Some(account_b.as_str()), false),
        ("claude_code", None, false),
    ] {
        let home = tempfile::tempdir().unwrap();
        let legacy = home.path().join("index.json");
        let database = home.path().join("tasks.sqlite");
        let (events, mut rx) = broadcast::channel(16);
        let mut handler = RuntimeWorkRpcHandler::with_event_sender("device", "unused", events);
        handler.store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
        let task = RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            "/tmp".into(),
            "Personal".into(),
            runtime,
        );
        handler
            .store
            .try_create_scoped_task(task, &account_a, "turn")
            .unwrap();
        let (cancel, _cancel_rx) = oneshot::channel();
        let (_stopped, stop) = oneshot::channel();
        let execution_id = handler.start_local_task_execution("task".into(), cancel, stop);
        let sink = ShellRuntimeEventSink {
            runtime,
            handler: handler.clone(),
            local_task_id: "task".into(),
            execution_id,
            request: ExecutionRequest {
                task_id: "task".into(),
                subtask_id: "turn".into(),
                ..Default::default()
            },
            transcript: Default::default(),
            requires_task_link: false,
            permission_revision: Some(uuid::Uuid::nil()),
        };
        let decide = if runtime == "acp" {
            sink.decide_acp("request".into(), json!({"title":"Write"}), true, None)
        } else {
            sink.decide("request".into(), "Write".into(), json!({}))
        };
        tokio::pin!(decide);
        loop {
            tokio::select! {
                _ = &mut decide => panic!("Approval settled before the response"),
                event = rx.recv() => {
                    if event.unwrap()["payload"]["data"].get("block").is_some() {
                        break;
                    }
                }
            }
        }
        let response = json!({
            "requestId":"request", "interactionScope":"turn",
            "answers":{"__mcp_approval":{"answers":["Allow"]}},
        });
        let accepted = if let Some(account_scope) = scope {
            handler.respond_scoped_personal_approval(json!({
                "taskId":"task", "accountScope":account_scope,
                "requestUserInputResponse":response,
            }))
        } else {
            handler.respond_to_shell_approval("task", &response, true, None)
        };
        assert_eq!(accepted.unwrap()["accepted"], true);
        assert!(decide.await, "{runtime} lost the valid local approval");
        let reopened = RuntimeWorkStore::open_device(legacy, &database, false);
        assert_eq!(
            reopened
                .sync_initial_turn_scope("task", "turn", true)
                .unwrap(),
            receipt_expected.then(|| account_a.clone()),
        );
        assert_eq!(
            reopened
                .sync_initial_turn_scope("task", "turn", false)
                .unwrap(),
            Some(account_a.clone()),
        );
    }
}

#[tokio::test(start_paused = true)]
async fn claude_approval_is_single_use_owner_and_turn_scoped() {
    use wegent_claude_harness::permission::ToolApproval;
    let directory = tempfile::tempdir().unwrap();
    let (events, mut rx) = broadcast::channel(16);
    let mut handler = RuntimeWorkRpcHandler::with_event_sender("device", "unused", events);
    handler.store = RuntimeWorkStore::new(directory.path().join("index.json"));
    let (cancel, _cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let execution_id = handler.start_local_task_execution("task".into(), cancel, stop);
    let sink = ShellRuntimeEventSink {
        runtime: "claude_code",
        handler: handler.clone(),
        local_task_id: "task".into(),
        execution_id,
        request: ExecutionRequest {
            task_id: "task".into(),
            subtask_id: "turn".into(),
            ..Default::default()
        },
        transcript: Default::default(),
        requires_task_link: false,
        permission_revision: Some(uuid::Uuid::nil()),
    };
    let decide = sink.decide(
        "request".into(),
        "Write".into(),
        json!({"path":"review.txt"}),
    );
    tokio::pin!(decide);
    let block = loop {
        tokio::select! {
            _ = &mut decide => panic!("Approval settled before owner response"),
            event = rx.recv() => {
                let data = &event.unwrap()["payload"]["data"];
                if let Some(block) = data.get("block"){break block.clone()}
            }
        }
    };
    assert_eq!(
        block["render_payload"]["toolArguments"]["path"],
        "review.txt"
    );
    let mut response = json!({"requestId":"request","interactionScope":"turn","answers":{"__mcp_approval":{"answers":["Allow"]}}});
    assert_eq!(
        handler
            .respond_to_shell_approval("task", &response, false, None)
            .unwrap()["accepted"],
        false
    );
    response["interactionScope"] = json!("other");
    assert_eq!(
        handler
            .respond_to_shell_approval("task", &response, true, None)
            .unwrap()["accepted"],
        false
    );
    response["interactionScope"] = json!("turn");
    assert_eq!(
        handler
            .respond_to_shell_approval("task", &response, true, None)
            .unwrap()["accepted"],
        true
    );
    assert_eq!(
        handler
            .respond_to_shell_approval("task", &response, true, None)
            .unwrap()["accepted"],
        false
    );
    assert!(decide.await);
    assert_eq!(
        sink.transcript.lock().unwrap().blocks()[0]["render_payload"]["interactionStatus"],
        "answered"
    );

    for (id, answers, status) in [
        (
            "decline",
            json!({"__mcp_approval":{"answers":["Decline"]}}),
            "answered",
        ),
        ("dismiss", json!({}), "cancelled"),
    ] {
        let mut decision = sink.decide(id.into(), "Write".into(), json!({}));
        assert!(futures_util::poll!(&mut decision).is_pending());
        response["requestId"] = json!(id);
        response["answers"] = answers.clone();
        assert_eq!(
            handler
                .respond_to_shell_approval("task", &response, true, None)
                .unwrap()["accepted"],
            true
        );
        assert!(!decision.await);
        let blocks = sink.transcript.lock().unwrap().blocks();
        let payload = blocks
            .iter()
            .map(|block| &block["render_payload"])
            .find(|payload| payload["requestId"] == id)
            .unwrap();
        assert_eq!(payload["interactionStatus"], status);
        if status == "answered" {
            assert_eq!(payload["response"]["answers"], answers);
        } else {
            assert!(payload.get("response").is_none());
        }
    }

    assert!(!sink.approval_expired());
    let mut expiring = sink.decide("second".into(), "Write".into(), json!({}));
    assert!(futures_util::poll!(&mut expiring).is_pending());
    tokio::time::advance(Duration::from_secs(301)).await;
    assert!(!expiring.await);
    assert!(sink.approval_expired());
    response["requestId"] = json!("second");
    assert_eq!(
        handler
            .respond_to_shell_approval("task", &response, true, None)
            .unwrap()["accepted"],
        false
    );
    assert!(sink
        .transcript
        .lock()
        .unwrap()
        .blocks()
        .iter()
        .any(|block| block["render_payload"]["interactionStatus"] == "expired"));
}

#[tokio::test]
async fn terminal_claude_transcript_closes_approval_before_its_waiter_drops() {
    use wegent_claude_harness::permission::ToolApproval;
    let (_dir, handler) = isolated_handler();
    let task = "approval-task";
    handler.upsert_local_task(RuntimeTaskLink::new_pending_with_runtime(
        task.into(),
        "/tmp".into(),
        "approval".into(),
        "claude_code",
    ));
    let (cancel, _cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let execution_id = handler.start_local_task_execution(task.into(), cancel, stop);
    let sink = ShellRuntimeEventSink {
        runtime: "claude_code",
        handler: handler.clone(),
        local_task_id: task.into(),
        execution_id,
        request: ExecutionRequest {
            task_id: task.into(),
            subtask_id: "turn".into(),
            ..Default::default()
        },
        transcript: Default::default(),
        requires_task_link: false,
        permission_revision: Some(uuid::Uuid::nil()),
    };
    let mut decision = sink.decide("native".into(), "Edit".into(), json!({"path":"example"}));
    assert!(futures_util::poll!(&mut decision).is_pending());
    assert_eq!(
        handler.pending_claude_approval_message(task).unwrap()["blocks"][0]["render_payload"]
            ["interactionStatus"],
        "pending"
    );
    let (_revoke, revocation) = tokio::sync::watch::channel(false);
    let mut url = Box::pin(sink.elicit(
        "url".into(),
        json!({"mode":"url","url":"https://example.test/login","elicitationId":"example"}),
        revocation,
    ));
    assert!(futures_util::poll!(&mut url).is_pending());
    assert!(handler.request_active_turn_stop(task));
    let blocks = sink.finish_transcript();
    let card = blocks
        .iter()
        .find(|block| block["render_payload"]["interactionKind"] == "mcp_url")
        .unwrap();
    assert_eq!(card["render_payload"]["interactionStatus"], "cancelled");
    assert!(card["render_payload"]["url"].is_null());
    drop(url);
    let outcome = ExecutionOutcome::Cancelled {
        message: "cancelled".into(),
    };
    let completion =
        ScheduledTurnGuard::new(handler.clone(), task.into(), sink.execution_id, None, None);
    handler
        .finish_shell_outcome(
            &sink,
            &ResponsesEventBuilder::new(task, "turn", ""),
            outcome,
            blocks,
            &completion,
            None,
        )
        .await;
    assert!(!handler.is_current_local_task_execution(task, execution_id));
    drop(decision);
    let link = handler.local_task_link(task).unwrap();
    let messages = cached_messages(&link);
    let card = &messages.last().unwrap()["blocks"][0];
    assert_eq!(card["status"], "done");
    assert_eq!(card["render_payload"]["interactionStatus"], "cancelled");
    assert!(handler.pending_claude_approval_message(task).is_none());
    let response = json!({"requestId":"native","interactionScope":"turn","answers":{"__mcp_approval":{"answers":["Allow"]}}});
    assert_eq!(
        handler
            .respond_to_shell_approval(task, &response, true, None)
            .unwrap()["accepted"],
        false
    );
}

#[tokio::test]
async fn claude_atomic_outcome_reports_failed_storage_without_publishing_success() {
    let task = "work";
    let (mut handler, root) =
        super::super::tests::isolated_runtime_work_handler("atomic-claude-outcome-failure");
    let database = root.join("tasks.sqlite");
    let index = root.join("index.json");
    handler.store = RuntimeWorkStore::open_device(index.clone(), &database, true);
    let (events, mut receiver) = broadcast::channel(32);
    handler.event_tx = Some(events);
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        task.into(),
        ".".into(),
        "Task".into(),
        "claude_code",
    );
    link.runtime_handle["executorSession"] = json!({"sessionId":"original"});
    handler.upsert_local_task(link);

    let db = rusqlite::Connection::open(&database).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_reply BEFORE INSERT ON runtime_work_messages
         BEGIN SELECT RAISE(ABORT, 'fixture rejected reply'); END;",
    )
    .unwrap();
    let (cancel, _cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    let execution = handler.start_local_task_execution(task.into(), cancel, stop);
    let mut request = ExecutionRequest {
        task_id: task.into(),
        subtask_id: "turn".into(),
        ..Default::default()
    };
    handler.prepare_claude_goal(
        task,
        &mut request,
        &json!({"initialGoal":{"objective":"Review the draft"}}),
    );
    handler
        .queue_turn(SpawnTurnRequest::new(
            task.into(),
            "claude_code".into(),
            request.clone(),
        ))
        .await
        .unwrap();
    crate::runtime_work::api_context::inject_current_session(
        &mut request,
        &handler.device_id,
        task,
    );
    let sink = ShellRuntimeEventSink::new(
        handler.clone(),
        "claude_code",
        task.into(),
        execution,
        request,
    );
    assert!(sink.transcript.lock().unwrap().launched_goal.is_some());
    let completion = ScheduledTurnGuard::new(handler.clone(), task.into(), execution, None, None);
    assert!(
        !handler
            .finish_shell_outcome(
                &sink,
                &ResponsesEventBuilder::new(task, "turn", ""),
                ExecutionOutcome::Completed {
                    content: "native reply".into()
                },
                Vec::new(),
                &completion,
                Some(ClaudeTurnSession {
                    session: json!({"agent":"ClaudeCode","sessionId":"replacement"}),
                    protected: false,
                }),
            )
            .await
    );

    let mut terminal = Vec::new();
    while let Ok(event) = receiver.try_recv() {
        assert_ne!(event["event"], "runtime.goal.updated");
        let kind = event["event"].as_str();
        if matches!(kind, Some("response.completed" | "response.failed")) {
            terminal.push(event);
        }
    }
    assert_eq!(terminal.len(), 1);
    assert_eq!(terminal[0]["event"], "response.failed");
    let reopened = RuntimeWorkStore::open_device(index, &database, false);
    let restored = reopened.get_task(task).unwrap();
    assert_eq!(restored.goal_status.as_deref(), Some("active"));
    assert_eq!(restored.goal_execution_status.as_deref(), Some("running"));
    assert_eq!(
        restored.runtime_handle["executorSession"]["sessionId"],
        "original"
    );
    assert!(restored.runtime_handle["messages"].is_null());
    assert_eq!(
        reopened.portable_turn(task, "turn").unwrap().unwrap()["status"],
        "not_committed"
    );
}

async fn settle_claude_turn(
    handler: &RuntimeWorkRpcHandler,
    task: &str,
    request: &ExecutionRequest,
    outcome: ExecutionOutcome,
) {
    settle_claude_sink(&start_claude_turn(handler, task, request), outcome).await;
}

fn start_claude_turn(
    handler: &RuntimeWorkRpcHandler,
    task: &str,
    request: &ExecutionRequest,
) -> ShellRuntimeEventSink {
    let (cancel, _cancel_rx) = oneshot::channel();
    let (_stopped, stop) = oneshot::channel();
    ShellRuntimeEventSink::new(
        handler.clone(),
        "claude_code",
        task.into(),
        handler.start_local_task_execution(task.into(), cancel, stop),
        request.clone(),
    )
}

async fn settle_claude_sink(sink: &ShellRuntimeEventSink, outcome: ExecutionOutcome) {
    let handler = &sink.handler;
    let task = &sink.local_task_id;
    let completion =
        ScheduledTurnGuard::new(handler.clone(), task.clone(), sink.execution_id, None, None);
    handler
        .finish_shell_outcome(
            sink,
            &ResponsesEventBuilder::new(task, &sink.request.subtask_id, ""),
            outcome,
            vec![],
            &completion,
            None,
        )
        .await;
}
#[tokio::test]
async fn project_form_wait_keeps_the_claim_until_answer_or_cancellation() {
    for cancel in [false, true] {
        let (handler, root) = super::super::tests::isolated_runtime_work_handler("project-form");
        {
            let mut scheduler = handler.turn_scheduler.lock().unwrap();
            scheduler.settings.max_concurrent_agent_tasks = 0;
            scheduler.settings.max_concurrent_stand_in_tasks = 0;
            scheduler.settings.max_concurrent_tasks = 0;
        }
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let project = store
            .create_project(serde_json::from_value(json!({"name":"Review"})).unwrap())
            .unwrap()
            .id;
        let agent = store
            .create_chat_agent(
                &project,
                serde_json::from_value(json!({
                    "name":"Review","runtime":"claude_code","execution_environment":"local",
                    "execution_mode":"auto","execution_device_id":"device-1","created_by_user_id":0
                }))
                .unwrap(),
            )
            .unwrap()
            .id;
        let bots = json!([{"id":"author","name":"Author","shell_type":"ClaudeCode","contextPassing":"previous_bot"},{"id":"reviewer","name":"Reviewer","shell_type":"ClaudeCode"}]);
        let team = json!({"id":uuid::Uuid::new_v4().to_string(),"name":"QA","leadId":"review","members":{"review":"sign off"}});
        let mut settings = store.personal_stand_in(0, "device-1").unwrap();
        settings["roles"] = json!([{"id":"review","name":"Reviewer","enabled":true,
            "prompt":"","executionDeviceId":"device-1","version":0,"tags":[],
            "migrationSource":"[\"previous-device\",0,\"original\"]",
            "collaboration":{"enabled":false,"allProjects":true,"projects":[],"excludedProjects":[],"tags":[]}}]);
        settings["teams"] = json!([team]);
        settings["transferredTeamDefinition"] = json!({"roleId":"review","definition":{
            "name":"Review","runtime":"claude_code","collaboration_model":"pipeline","bot":bots
        }});
        store
            .save_personal_stand_in(0, "device-1", settings)
            .unwrap();
        store
            .adopt_personal_project_team(
                0,
                "device-1",
                &project,
                &team,
                &BTreeMap::from([("review".into(), agent.clone())]),
            )
            .unwrap();
        let group = &store.get_project(&project).unwrap().metadata["collaboration_groups"][0]["id"];
        let issue = if cancel {
            // Direct creation queues the native group without a desktop manager payload.
            store.create_task(&project,serde_json::from_value(json!({
                "title":"Review issue","assignee_group_id":group
            })).unwrap()).unwrap()
        } else {
            let issue = store.create_task(&project,serde_json::from_value(json!({"title":"Review issue"})).unwrap()).unwrap();
            // The desktop assigns an existing Issue with a locally materialized manager request.
            let assignment = json!({"version":issue.version,"assignee_group_id":group,
                "execution_payload":{"managerRuntimeRequest":{"runtime":"claude_code","executionRequest":{"user_id":0}}}});
            store.update_task(&project,&issue.id,serde_json::from_value(assignment).unwrap()).unwrap()
        }.id;
        let claim = store
            .claim_next_execution_for_runtime(Some("device-1"), "test", 300)
            .unwrap()
            .unwrap();
        let task = claim.runtime_task_id.as_deref().unwrap();
        store
            .request_runtime_start(claim.id, "device-1", task, 300)
            .unwrap();
        store
            .confirm_runtime_accepted(claim.id, "device-1", task, 300)
            .unwrap();
        store.mark_runtime_running(task).unwrap();
        let payload = claim.execution_payload.as_ref().unwrap();
        let origin = &payload["origin"];
        let mut request =
            execution_request(payload).expect("The claimed project must materialize a first turn");
        apply_runtime_payload_metadata(&mut request, payload);
        assert_eq!(request.extra["user_id"], 0);
        assert_eq!(request.extra["team_ref"], agent);
        assert_eq!(request.extra["collaboration_model"], "pipeline");
        let mut first = SpawnTurnRequest::new(task.into(), "claude_code".into(), request);
        let mut link = RuntimeTaskLink::new_pending(
            task.into(),
            root.to_string_lossy().into_owned(),
            "Review".into(),
        );
        link.runtime = "claude_code".into();
        link.runtime_handle["origin"] = origin.clone();
        handler.store.upsert_task(link);
        handler.begin_personal_pipeline(&mut first).unwrap();
        handler.store.update_task(task, |link| {
            store_runtime_execution_request(&mut link.runtime_handle, &first.request)
        });
        let wait = ExecutionOutcome::WaitingForUserInput {
            stop_reason: "tool_deferred".into(),
        };
        settle_claude_turn(&handler, task, &first.request, wait).await;
        assert_eq!(
            store
                .execution_by_runtime_task_id(task)
                .unwrap()
                .unwrap()
                .status,
            "running"
        );
        handler.resume_personal_handoffs().await;
        assert!(handler
            .turn_scheduler
            .lock()
            .unwrap()
            .queued_turns
            .is_empty());
        if cancel {
            handler.cancel_task(json!({"taskId":task})).await.unwrap();
            assert_eq!(
                store.list_executions(&project, None, None, true).unwrap()[0].status,
                "cancelled"
            );
            handler.resume_personal_handoffs().await;
            assert!(handler
                .turn_scheduler
                .lock()
                .unwrap()
                .queued_turns
                .is_empty());
        } else {
            let address = handler.send_message_from_owner(json!({
                "taskId":task,"message":"Use statute 42","executionRequest":{"prompt":"Use statute 42","task_id":task,"subtask_id":"answer"}
            }),true).await.unwrap();
            assert_ne!(address["success"], false, "{address}");
            let mut queued = handler
                .turn_scheduler
                .lock()
                .unwrap()
                .queued_turns
                .pop_front()
                .unwrap();
            handler
                .restore_personal_bot_grants(task, &mut queued.request)
                .unwrap();
            assert_eq!(queued.request.extra["user_id"], 0);
            assert_eq!(queued.request.bot[0]["id"], "author");
            assert_eq!(queued.request.prompt, "Use statute 42");
            settle_claude_turn(
                &handler,
                task,
                &queued.request,
                ExecutionOutcome::Completed {
                    content: "Finding 42".into(),
                },
            )
            .await;
            let mut next = tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    if let Some(next) = handler
                        .turn_scheduler
                        .lock()
                        .unwrap()
                        .queued_turns
                        .pop_front()
                    {
                        break next;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap_or_else(|_| {
                panic!(
                    "Reviewer handoff failed: {:?}",
                    handler
                        .local_task_link(task)
                        .map(|link| link.runtime_handle["startupFailure"].clone())
                )
            });
            handler
                .restore_personal_bot_grants(task, &mut next.request)
                .unwrap();
            assert_eq!(next.request.bot[0]["id"], "reviewer");
            assert!(next.request.prompt.as_str().unwrap().contains("Finding 42"));
            assert_eq!(
                store
                    .execution_by_runtime_task_id(task)
                    .unwrap()
                    .unwrap()
                    .status,
                "running"
            );
            settle_claude_turn(
                &handler,
                task,
                &next.request,
                ExecutionOutcome::Completed {
                    content: "Signed 42".into(),
                },
            )
            .await;
            assert_eq!(
                store.list_executions(&project, None, None, true).unwrap()[0].status,
                "completed"
            );
            let comments = store.list_comments(&project, &issue, 0).unwrap();
            let receipts: Vec<_> = comments
                .iter()
                .filter(|comment| comment.content == "Signed 42")
                .collect();
            assert_eq!(receipts.len(), 1);
            assert_eq!(receipts[0].sender_type, "agent");
            assert_eq!(receipts[0].sender_id, agent);
            assert_eq!(receipts[0].metadata["execution_id"], claim.id);
        }
        drop(store);
        fs::remove_dir_all(root).unwrap();
    }
}
