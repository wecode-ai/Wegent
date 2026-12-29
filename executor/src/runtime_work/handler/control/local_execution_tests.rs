use super::tests::{context, seed, EnvGuard};
use super::*;

#[test]
fn continuation_resumes_the_original_native_thread_once_and_injects_control() {
    run_native_control(false);
}

#[test]
fn local_cloud_conversation_uses_materialization_and_device_dispatch() {
    run_native_control(true);
}

fn run_native_control(cloud_bound: bool) {
    use std::os::unix::fs::PermissionsExt;
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let _sqlite = (!cloud_bound).then(|| EnvGuard::set("WEWORK_DESKTOP_DATA_SCHEMA", "3"));
            let _native_env: Vec<_> = [
                "CODEX_HOME",
                "WEGENT_CODEX_HOME",
                "WEGENT_WORKBENCH_HOME",
                "WEGENT_CAPABILITIES_HOME",
                "CODEX_SQLITE_HOME",
            ]
            .into_iter()
            .map(|key| EnvGuard::set(key, root.path().join(key).to_str().unwrap()))
            .collect();
            let log = root.path().join("native-calls.jsonl");
            let binary = root.path().join("codex-test.sh");
            fs::write(&binary, crate::test_env::with_codex_bundled_catalog(&format!(r#"#!/bin/sh
        active_thread=thread-target
        pending=
        send_turn_receipt() {{
          printf '%s\n' '{{"id":'"$1"',"result":{{"turn":{{"id":"turn-control"}}}}}}'
        }}
        complete_turn() {{
          printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"'"$active_thread"'","turn":{{"id":"turn-control","status":"completed"}}}}}}'
        }}
        while IFS= read -r line; do
          printf '%s\n' "$line" >> '{}'
          request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
          case "$line" in
            *'"method":"initialize"'*) printf '%s\n' '{{"id":'"$request_id"',"result":{{"protocolVersion":1}}}}' ;;
            *'"method":"initialized"'*) ;;
            *'"method":"thread/unsubscribe"'*) printf '%s\n' '{{"id":'"$request_id"',"result":{{"status":"notLoaded"}}}}' ;;
            *'"method":"thread/resume"'*) active_thread=thread-target; printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-target"}}}}}}' ;;
            *'"method":"thread/start"'*) active_thread=thread-automation; printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-automation"}}}}}}' ;;
            *'"method":"thread/read"'*) printf '%s\n' '{{"id":'"$request_id"',"result":{{"thread":{{"id":"thread-target","cwd":"/tmp","status":"idle","turns":[]}}}}}}' ;;
            *'"method":"thread/turns/list"'*) printf '%s\n' '{{"id":'"$request_id"',"result":{{"data":[],"nextCursor":null}}}}' ;;
            *'"method":"test/release"'*)
              printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}'
              [ -n "$pending" ] || continue
              send_turn_receipt "$pending"
              pending=
              complete_turn
              ;;
            *'"method":"turn/start"'*)
              if [ "$active_thread" = thread-target ] && [ '{cloud_bound}' = false ]; then
                pending=$request_id
              else
                send_turn_receipt "$request_id"
              fi
              printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"'"$active_thread"'","turn":{{"id":"turn-control","status":"inProgress"}}}}}}'
              if [ "$active_thread" = thread-target ]; then
                printf '%s\n' '{{"method":"item/completed","params":{{"threadId":"thread-target","turnId":"turn-control","item":{{"id":"native-user","type":"userMessage","content":[{{"type":"text","text":"Fix failed checks in this workspace"}}]}}}}}}'
                printf '%s\n' '{{"method":"item/started","params":{{"threadId":"thread-target","turnId":"turn-control","item":{{"id":"answer","type":"agentMessage","phase":"final_answer","text":""}}}}}}'
                printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"threadId":"thread-target","turnId":"turn-control","itemId":"answer","delta":"First"}}}}'
              fi
              [ -n "$pending" ] || complete_turn
              ;;
            *) [ -z "$request_id" ] || printf '%s\n' '{{"id":'"$request_id"',"result":{{}}}}' ;;
          esac
        done
        "#, log.display()))).unwrap();
            fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
            let attachment = root.path().join("resource.txt");
            fs::write(&attachment, "owned resource").unwrap();
            let workspace = root.path().to_string_lossy().into_owned();
            let app = axum::Router::new()
                .route("/api/v1/runtime-tasks/cloud-context", axum::routing::get(|| async {
                    axum::Json(json!({"task_id":"target","cloud_project_id":"project"}))
                }))
                // APP devices must never use remote control, even when bound to a cloud project.
                .route("/api/runtime-work/send", axum::routing::post(|| async { axum::http::StatusCode::FORBIDDEN }))
                .route("/api/runtime-work/create", axum::routing::post(|| async { axum::http::StatusCode::FORBIDDEN }))
                .route("/api/runtime-work/materialize", axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                    let workspace = workspace.clone();
                    let attachment = attachment.clone();
                    async move {
                        assert_eq!(body["schemaVersion"], 2);
                        assert_eq!(body["compileOnDevice"], true);
                        assert!(body.get("executionRequest").is_none());
                        let creating = body["newSession"] == true;
                        if creating {
                            assert_eq!(body["projectId"], 7);
                            assert_eq!(body["attachmentIds"], json!([43]));
                            assert_eq!(body["modelId"], "creation-model");
                        } else {
                            assert_eq!(body["taskId"], "target");
                            assert_eq!(body["origin"]["cloudProjectId"], "project");
                            assert_eq!(body["modelId"], "test");
                        }
                        assert_eq!(body["modelType"], "runtime");
                        let mut request = ExecutionRequest {
                            task_id: body["taskId"].as_str().unwrap().into(),
                            subtask_id: "materialized-turn".into(),
                            prompt: body["message"].clone(),
                            new_session: creating,
                            bot: json!([{"id":0,"shell_type":"Codex"}]),
                            model_config: json!({}),
                            ..Default::default()
                        };
                        if creating {
                            request.extra.insert("attachments".into(), json!([{"file_path":attachment}]));
                        } else {
                            request.extra.insert("origin".into(), body["origin"].clone());
                        }
                        axum::Json(json!({"payload":{
                            "schemaVersion":2,"taskId":body["taskId"],"runtime":"codex",
                            "workspacePath":workspace,"message":body["message"],
                            "executionRequest":request
                        }}))
                    }
                }));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let backend = format!("http://{}/api", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let mut ctx = context("caller");
            ctx.request.backend_url = Some(backend);
            ctx.request.auth_token = Some("synthetic-token".into());
            let (events, mut received) = tokio::sync::broadcast::channel(128);
            let mut progress = received.resubscribe();
            let handler = RuntimeWorkRpcHandler::with_event_sender(
                "control-test-device", binary.to_str().unwrap(), events,
            );
            seed(&handler, "caller");
            let mut target = seed(&handler, "target");
            target.workspace_path = root.path().to_string_lossy().into_owned();
            if cloud_bound {
                target.runtime_handle["cloudProjectId"] = json!("project");
                target.runtime_handle["origin"] = json!({"type":"project_chat","cloudProjectId":"project","projectStore":"cloud"});
            }
            handler.store.upsert_task(target);
            handler.retain_runtime_model_config(
                "target",
                &json!({"model_id":"test","protocol":"openai-responses"}),
            );
            let question = json!({"delivery":"async","itemId":"choice","interactionScope":"previous"});
            handler.persist_async_question_interaction("target", &json!({
                "method":"item/completed",
                "params":{"threadId":"thread-target","turnId":"previous","item":{
                    "id":"choice","type":"agentMessage",
                    "questions":[{"title":"Which project?", "options":["A","B"]}]
                }}
            }).into());
            assert!(handler.has_pending_async_question("target", &question).await.unwrap());
            let message = "    Fix failed checks in this workspace\n";
            let args = json!({"conversation_id":workbench_control::conversation_id("control-test-device","target"),"message":message,"request_key":"repo:pr:head:run:attempt"});
            let first = handler
                .control_operation(&ctx, "continue_conversation", args.clone())
                .await
                .unwrap();
            if !cloud_bound {
                // Hold the turn/start receipt until the independent native stream has delivered text.
                let delta = tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        let event = progress.recv().await.unwrap();
                        if event["payload"]["taskId"] == "target" && event["event"] == "response.output_text.delta" {
                            break;
                        }
                    }
                }).await;
                let refresh = tokio::time::timeout(Duration::from_secs(5),
                    handler.read_thread_transcript(json!({
                        "taskId":"target", "refresh":true, "transcriptProtocolVersion":2,
                    }), None),
                ).await;
                let matching = rusqlite::Connection::open_with_flags(
                    handler.task_store_path.as_path(), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                ).and_then(|db| db.query_row(
                    "SELECT count(*) FROM runtime_work_presentations
                     WHERE task_id = 'target' AND client_id = ?1 AND json_extract(CAST(payload AS TEXT), '$.turnId') = 'turn-control'",
                    [first["operation"]["operation_id"].as_str()], |row| row.get::<_, usize>(0),
                ));
                handler.codex_app_server.request("test/release", json!({})).await.unwrap();
                delta.expect("the main chat must receive text while the native receipt is outstanding");
                assert_eq!(matching.unwrap(), 1);
                let transcript = refresh.expect("refresh before turn/start receipt").unwrap();
                let users: Vec<_> = transcript["messages"].as_array().unwrap().iter()
                    .filter(|row| row["role"] == "user").collect();
                assert_eq!(users.len(), 1, "{transcript}");
                assert_eq!(users[0]["id"], "native-user");
                assert_eq!(users[0]["source"]["source"], "wework_control");
                assert_eq!(users[0]["turnId"], "turn-control");
                assert_eq!(users[0]["clientUserMessageId"], first["operation"]["operation_id"]);
                assert_eq!(users[0]["content"], message);
                let items = &transcript["turns"][0]["items"];
                assert_eq!(items[0]["message"]["clientUserMessageId"], first["operation"]["operation_id"]);
                assert_eq!(items[1]["content"], "First");
            }
            assert_eq!(first["operation"]["delivery_status"], "accepted");
            let second = handler
                .control_operation(&ctx, "continue_conversation", args)
                .await
                .unwrap();
            assert_eq!(second["duplicate"], true);
            assert_eq!(
                second["operation"]["operation_id"],
                first["operation"]["operation_id"]
            );
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            let calls = loop {
                let calls: Vec<Value> = fs::read_to_string(&log)
                    .unwrap_or_default()
                    .lines()
                    .filter_map(|line| serde_json::from_str(line).ok())
                    .collect();
                if calls.iter().any(|call| call["method"] == "turn/start")
                    && !handler.is_busy_local_task("target")
                {
                    break calls;
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "Native continuation did not finish: {:?}",
                    handler.store.get_task("target")
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            };
            assert_eq!(
                calls
                    .iter()
                    .filter(|call| call["method"] == "turn/start")
                    .count(),
                1
            );
            // A control continuation has no optimistic user bubble in the receiving pane.
            let operation = &first["operation"]["operation_id"];
            let mut started = false;
            let mut received_text = false;
            let mut completed = false;
            while !received.is_empty() {
                let event = received.try_recv().unwrap();
                let payload = &event["payload"];
                if payload["taskId"] != "target" {
                    continue;
                }
                if event["event"] == "response.created" {
                    assert!(!started);
                    started = true;
                    assert_eq!(payload["subtaskId"], "turn-control");
                    assert_eq!(&payload["clientUserMessageId"], operation);
                    let user = &payload["runtimeGeneratedUserMessage"];
                    assert_eq!(&user["id"], operation);
                    assert_eq!(user["message"], message);
                    assert_eq!(user["source"]["source"], "wework_control");
                } else if event["event"] == "response.output_text.delta"
                    || event["event"] == "response.completed"
                {
                    assert!(started, "the main chat received {} before the summary", event["event"]);
                    received_text |= event["event"] == "response.output_text.delta";
                    completed |= event["event"] == "response.completed";
                    assert!(payload.get("runtimeGeneratedUserMessage").is_none());
                }
            }
            assert!(received_text && completed);
            assert!(handler.has_pending_async_question("target", &question).await.unwrap());
            {
                let routing = handler.thread_event_routing.lock().unwrap();
                let route = &routing.routes["thread-target"];
                assert!(!route.request.extra.contains_key("runtime_generated_user_message"));
            }
            let resumed = calls
                .iter()
                .find(|call| call["method"] == "thread/resume")
                .unwrap();
            let unloaded_at = calls
                .iter()
                .position(|call| call["method"] == "thread/unsubscribe")
                .unwrap();
            let resumed_at = calls
                .iter()
                .position(|call| call["method"] == "thread/resume")
                .unwrap();
            assert!(unloaded_at < resumed_at);
            assert_eq!(calls[unloaded_at]["params"]["threadId"], "thread-target");
            assert_eq!(resumed["params"]["threadId"], "thread-target");
            assert_eq!(
                resumed["params"]["config"]["mcp_servers"]["wework_control"]["enabled"],
                true
            );
            let instructions = resumed["params"]["developerInstructions"].as_str().unwrap();
            assert!(instructions.contains("wework-runtime"));
            assert!(instructions.contains("personal Wework operations use wework_control"));
            assert!(!instructions.contains("For weekly reports"));
            if cloud_bound {
                let error = handler.control_operation(&ctx, "create_automation", json!({"name":"CI monitor","prompt":"Check CI","schedule":{"type":"interval","value":5,"unit":"minutes"},"timezone":"Asia/Shanghai","conversation_id":workbench_control::conversation_id("control-test-device","target"),"enabled":false})).await.unwrap_err();
                assert_eq!(error.code, "project_automation_required");
            } else {
            let automation = handler.control_operation(&ctx, "create_automation", json!({"name":"CI monitor","prompt":"Check CI and continue the matching conversation","schedule":{"type":"interval","value":5,"unit":"minutes"},"timezone":"Asia/Shanghai","conversation_id":workbench_control::conversation_id("control-test-device","target"),"enabled":false})).await.unwrap();
            let run = handler
                .control_operation(
                    &ctx,
                    "run_automation",
                    json!({"automation_id":automation["automation"]["id"]}),
                )
                .await
                .unwrap();
            assert_eq!(run["run"]["status"], "running");
            let automation_task = run["run"]["taskId"].as_str().unwrap();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let calls = fs::read_to_string(&log).unwrap();
                if calls.contains("thread/start") && !handler.is_busy_local_task(automation_task) {
                    break;
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "Scheduled native execution did not finish"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let calls: Vec<Value> = fs::read_to_string(&log)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let started = calls
                .iter()
                .find(|call| call["method"] == "thread/start")
                .unwrap();
            assert_eq!(
                started["params"]["config"]["mcp_servers"]["wework_control"]["enabled"],
                true
            );
            let runs = handler
                .control_operation(
                    &ctx,
                    "list_automation_runs",
                    json!({"automation_id":automation["automation"]["id"]}),
                )
                .await
                .unwrap();
            assert_eq!(runs["items"][0]["status"], "succeeded");
            }
            handler
                .sync_creation_model_profiles(
                    json!({"profiles":[{"runtime":"codex","modelName":"creation-model",
                "modelConfig":{"model_id":"test","protocol":"openai-responses"}}]}),
                )
                .unwrap();
            let mut creation = json!({
                "message":"Start an independent configured conversation","title":"Configured creation",
                "workspace_path":root.path(),"options":{"runtime":"codex",
                "modelSelection":{"modelName":"creation-model","modelType":"runtime","options":{
                    "reasoningEffort":"high","permissionMode":"read-only","collaborationMode":"plan"}}}
            });
            if cloud_bound {
                creation["options"]["projectId"] = json!(7);
                creation["options"]["attachmentIds"] = json!([43]);
            }
            let created = handler.control_operation(&ctx, "create_conversation", creation).await.unwrap();
            assert_eq!(created["accepted"], true);
            let created_id = created["taskId"].as_str().unwrap();
            assert!(created.get("runtimeHandle").is_none());
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let calls: Vec<Value> = fs::read_to_string(&log)
                    .unwrap()
                    .lines()
                    .filter_map(|line| serde_json::from_str(line).ok())
                    .collect();
                let plan_turn = calls
                    .iter()
                    .find(|call| call.pointer("/params/collaborationMode/mode") == Some(&json!("plan")));
                if let Some(turn) = plan_turn {
                    assert_eq!(
                        turn["params"]["permissions"],
                        CODEX_READ_ONLY_PERMISSION_PROFILE
                    );
                    assert_eq!(
                        turn["params"]["collaborationMode"]["settings"]["reasoning_effort"],
                        "high"
                    );
                    assert_eq!(
                        handler.store.get_task(created_id).unwrap().workspace_path,
                        root.path().to_string_lossy()
                    );
                    break;
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "Configured creation did not reach the native runtime: {calls:?}"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            handler.codex_app_server.restart().await;
            server.abort();
        });
}
