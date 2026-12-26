use super::*;

struct ReleaseSend(Arc<tokio::sync::Semaphore>);
impl ReleaseSend {
    fn release(&self) {
        self.0.close();
    }
}
impl Drop for ReleaseSend {
    fn drop(&mut self) {
        self.release();
    }
}

fn record(kind: &str, message: Option<&str>) -> Value {
    json!({"status":if message.is_some(){"waiting"}else{"receipting"},"owner_key":"user:7","user_id":7,"task_id":"task","observation_id":"source","source":{"kind":kind,"id":"chat"},"recipient_id":"alice","message_id":message,"conversation_id":message.map(|_|"chat"),"after_sequence":0,"started_at":0,"expires_at":i64::MAX,"feedback":[]})
}

fn event(id: &str, quote: Option<&str>) -> Value {
    json!({"id":id,"eventType":"message.received","isOwn":false,"senderId":"alice","conversationId":"chat","quotedMessageId":quote,"at":"2026-12-02T12:00:00+08:00","text":"Result"})
}

#[test]
fn dingtalk_inquiry_terminal_issue_cancels_idle_and_queued_feedback() {
    let _test_lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(verify_terminal_issue_inquiry_lifecycle());
}

async fn verify_terminal_issue_inquiry_lifecycle() {
    let root = tempfile::tempdir().unwrap();
    let _env =
        super::super::super::super::control::tests::EnvGuard::home(root.path().to_str().unwrap());
    let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["roles"] = json!([crate::test_env::stand_in_role("mac")]);
    settings["roles"][0]["enabled"] = json!(true);
    let project = store
        .create_project(serde_json::from_value(json!({"name":"Inquiry lifecycle"})).unwrap())
        .unwrap();
    let mut board_config = project.metadata["board_config"].clone();
    board_config["statuses"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"cancelled","name":"Cancelled","color":"gray"}));
    let project = store
        .update_project(
            &project.id,
            serde_json::from_value(json!({"version":project.version,"board_config":board_config}))
                .unwrap(),
        )
        .unwrap();
    settings["roles"][0]["collaboration"] = json!({
        "enabled":true,"allProjects":false,"projects":[{"id":project.id,"store":"local"}],
        "excludedProjects":[],"tags":[],"policy":{"automatic":true,"askBeforeAct":true}
    });
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    for (terminal, route) in [
        ("completed", "idle"),
        ("cancelled", "queued"),
        ("completed", "ordinary"),
    ] {
        let issue = store
            .create_task(
                &project.id,
                serde_json::from_value(json!({"title":"Inquiry question","assignee_user_id":7}))
                    .unwrap(),
            )
            .unwrap();
        let assignment = format!(
            "{}-{}",
            issue.id,
            issue.metadata["assignment_history"]
                .as_array()
                .unwrap()
                .len()
        );
        let task = format!("task-{route}");
        let origin = json!({"type":"issue_dispatch","trigger":"assignment","userId":7,"standInId":"default","cloudProjectId":project.id,"projectStore":"local","loopItemId":issue.id,"humanAssignmentId":assignment});
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: task.clone(),
            status: "done".into(),
            runtime_handle: json!({"origin":origin}),
            ..Default::default()
        });
        let link = handler.local_task_link(&task).unwrap();
        assert!(
            handler.inquiry_role(7, "default", &link).await.is_ok(),
            "Active linked issue is eligible"
        );
        let mut row = record("direct", Some("question"));
        row["task_id"] = json!(task);
        row["role_id"] = json!("default");
        row["device_id"] = json!("mac");
        row["observation_id"] = json!(route);
        let command = "feedback-command";
        let marker = json!({"inquiryId":route,"commandId":command});
        if route == "queued" {
            row["accepted_commands"][command] = json!(true);
        }
        let ordinary = json!({"source":row["source"],"message":event("answer",None),"roleIds":["another-role"]});
        if route == "ordinary" {
            remember_feedback(&mut row, &ordinary["message"], "unquoted");
        }
        event_store::update(
            &handler.event_subscription_path(),
            event_store::Scope::Row("inquiries", route),
            |state| {
                state["inquiries"][route] = row;
                Ok(())
            },
        )
        .unwrap();
        if route == "queued" {
            assert!(handler
                .validate_dingtalk_feedback_admission(&link, &marker, Some(command))
                .is_ok());
        }
        store
            .update_task(
                &project.id,
                &issue.id,
                serde_json::from_value(json!({"version":issue.version,"status":terminal})).unwrap(),
            )
            .unwrap();
        if route == "idle" {
            // Maintenance already reads the issue even with no provider reply.
            handler.poll_dingtalk_inquiries(true).await.unwrap();
        } else if route == "queued" {
            let error = handler
                .validate_dingtalk_feedback_current(&link, &marker, Some(command))
                .await
                .unwrap_err();
            assert_eq!(error.code, "subscription_cancelled");
            assert!(handler
                .validate_dingtalk_feedback_admission(&link, &marker, Some(command))
                .is_err());
        } else {
            // Ordinary intake sees a candidate after the board closes, but
            // before the next periodic inquiry maintenance reconciles it.
            let inquiries = handler.current_dingtalk_inquiries(7).unwrap();
            assert_eq!(
                handler
                    .claim_dingtalk_inquiry_reply(&inquiries, &ordinary)
                    .await
                    .unwrap(),
                InquiryIntake::Ordinary
            );
        }
        let row = handler.read_inquiry(route).unwrap();
        assert_eq!(row["status"], "cancelled");
        assert_eq!(row["error_code"], "issue_terminal");
        assert!(!is_collecting(&row));
        assert!(feedback_ready(&row).is_empty());
    }
}

#[test]
fn dingtalk_inquiry_protocol_preserves_rapid_reply_and_queues_original_runtime_task() {
    verify_direct_inquiry(false);
}

#[test]
fn project_dingtalk_inquiry_resumes_only_the_current_assignment() {
    verify_direct_inquiry(true);
}

fn verify_direct_inquiry(project: bool) {
    let _test_lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let root=tempfile::tempdir().unwrap();
            let _env=super::super::super::super::control::tests::EnvGuard::home(root.path().to_str().unwrap());
            let mut handler=RuntimeWorkRpcHandler::new("inquiry-device","unused");
            handler.store=RuntimeWorkStore::new(root.path().join("runtime.json"));
            handler.task_store_path=Arc::new(root.path().join("tasks.sqlite"));
            handler.turn_queue_path=Arc::new(root.path().join("turns.json"));
            handler.worktrees=WorktreeManager::new(root.path().join("worktrees.json"));
            handler.turn_scheduler=Arc::new(Mutex::new(RuntimeTurnScheduler::new(RuntimeSettings{max_concurrent_tasks:0,max_concurrent_stand_in_tasks:0,max_concurrent_agent_tasks:0},VecDeque::new())));
            handler.command_journal=Arc::new(Mutex::new(Default::default()));
            super::super::super::super::tests::native_history_test_support::install_native_model_discovery(&mut handler,root.path());
            let goal=json!({"objective":"Collect all feedback","status":"active","createdAt":now_ms(),"tokenBudget":500});
            let native_goal_path=root.path().join("thread_goal_get.json");
            std::fs::write(&native_goal_path,json!({"goal":goal}).to_string()).unwrap();
            for method in ["thread_archive", "thread_unarchive"] {
                std::fs::write(root.path().join(format!("{method}.json")), "{}").unwrap();
            }
            let thread_id="11111111-1111-4111-8111-111111111111";
            let store=LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
            let source=json!({"providerId":DINGTALK_PROVIDER,"profile":"inquiry-org:owner","accountId":"fixture-account","kind":"direct","id":"alice","name":"Alice"});
            let mut settings=store.personal_stand_in(7,"inquiry-device").unwrap();
            settings["primary"]=json!({"enabled":true,"prompt":"","preferences":""});
            let mut ordinary_role=crate::test_env::stand_in_role("inquiry-device");
            ordinary_role["enabled"]=json!(true);
            let mut ordinary_source=source.clone();
            ordinary_source["policy"]=json!({"automatic":true,"askBeforeAct":true,"immediate":true,"sessionStrategy":"reuse"});
            ordinary_role["connections"]=json!([ordinary_source]);
            settings["roles"]=json!([ordinary_role]);
            let settings=store.save_personal_stand_in(7,"inquiry-device",settings).unwrap();
            let identity=super::super::super::super::stand_in_conversations::scoped_conversation_task_id(7,None,&Value::Null).unwrap();
            let task_id=if project { "project-member".to_owned() } else { handler.store.reserve_identity_conversation(&identity).unwrap() };
            let origin=if project {
                json!({"type":"board_task","projectStore":"backend","dispatchRole":"member",
                    "dispatchId":"dispatch","assignment_id":"assignment","executionId":91,"cloudProjectId":"1001","loopItemId":"issue",
                    "project_coordination":{"projectId":"1001","groupId":"101","commandId":"command-1",
                    "userId":7,"deviceId":"inquiry-device","generation":"generation-1","inputDigest":"digest"}})
            } else {
                json!({"type":"stand_in_identity","initiatedBy":"stand_in_identity","userId":7,"deviceId":"inquiry-device","standInId":null,"runtimeTaskId":task_id,"askBeforeAct":true})
            };
            handler.store.upsert_task(RuntimeTaskLink {local_task_id:task_id.clone(),runtime:"codex".into(),thread_id:Some(thread_id.into()),status:"done".into(),goal_status:Some("active".into()),workspace_path:root.path().to_str().unwrap().into(),runtime_handle:json!({"origin":origin,"executionRequest":{"user_id":7,"origin":origin,"runtime_command_id":"ask"},"modelSelection":{"modelName":"gpt-test","modelType":"runtime","options":{}}}),..Default::default()});
            if project {
                handler.store.update_task(&task_id, |link| {
                    link.runtime_handle["collaborationCoordinatorIdentity"] = json!({
                        "authToken":"scoped-test","context":origin["project_coordination"]
                    });
                });
            }
            let provider_source=source.clone();
            let collections=Arc::new(AtomicU64::new(0));
            let provider_collections=collections.clone();
            let app=axum::Router::new().route("/wework/connections/v1/rpc",axum::routing::post(move |axum::Json(body):axum::Json<Value>| {
                let source=provider_source.clone();
                let collections=provider_collections.clone();
                async move {
                    let result=match body["method"].as_str().unwrap() {
                        "listResources"=>json!({"items":[source]}),
                        "validate"=>body["input"].clone(),
                        "initializeObservation"=>json!({"source":body["input"],"checkpoint":{"cursor":0}}),
                        "collectObservation"=>{
                            collections.fetch_add(1, Ordering::SeqCst);
                            let cursor=body["input"]["checkpoint"]["cursor"].as_u64().unwrap();
                            let (message, quote, text) = match cursor {
                                0 => ("rapid", Some("sent-1"), "Complete answer: 123"),
                                1 => ("additional", None, "Additional context"),
                                2 => ("correction", Some("sent-1"), "Correction: 456"),
                                _ => ("late", Some("sent-1"), "After completion"),
                            };
                            let mut reply=event(message,quote);
                            reply["text"]=json!(text);
                            reply["at"]=json!(chrono::Utc::now().to_rfc3339());
                            json!({"events":[reply],"nextCheckpoint":{"cursor":cursor+1}})
                        },
                        method=>panic!("Unexpected provider request {method}"),
                    };
                    axum::Json(json!({"ok":true,"result":result}))
                }
            }));
            let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address=listener.local_addr().unwrap();
            let issue = Arc::new(Mutex::new(json!({
                "id":"issue","cloud_project_id":"1001","status":"in_progress",
                "permissions":{"execute":true},"coordination":{"dispatchId":"dispatch","assignments":[
                    {"assignmentId":"assignment","executionId":91,"assigneeType":"agent","status":"running"}]}
            })));
            let current = issue.clone();
            let issue_reads = Arc::new(AtomicU64::new(0));
            let reads = issue_reads.clone();
            let scope = origin["project_coordination"].clone();
            let app = app.route("/api/users/me", axum::routing::get(|| async { axum::Json(json!({"id":7})) }))
                .route("/api/v1/cloud-projects/1001/coordinator-bindings/101/commands/command-1/authorization",
                    axum::routing::get(move |headers:axum::http::HeaderMap| async move {
                        axum::Json(json!({"authorized":headers["authorization"] == "Bearer scoped-test","context":scope}))
                    }))
                .route("/api/v1/loop-items/issue", axum::routing::get(move || {
                    reads.fetch_add(1, Ordering::SeqCst);
                    let value = current.lock().unwrap().clone();
                    async move { axum::Json(value) }
                }));
            if project {
                handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
                    backend_url: format!("http://{address}"),
                    auth_token: "test".into(),
                    authenticated_user_id: Some(7),
                    ..Default::default()
                })));
            }
            let server=tokio::spawn(async move { axum::serve(listener,app).await.unwrap() });
            handler.configure_connection_host(json!({"url":format!("http://{address}/wework/connections/v1/rpc"),"token":"a".repeat(64)})).unwrap();
            let entered=Arc::new(tokio::sync::Notify::new());
            let release=Arc::new(tokio::sync::Semaphore::new(0));
            let release_send=ReleaseSend(release.clone());
            let sends=Arc::new(AtomicU64::new(0));
            let fixture=crate::runtime_work::dingtalk::inquiry_cli_fixture::install("inquiry-org:owner",Arc::new({let entered=entered.clone();let release=release.clone();let sends=sends.clone();move |args| {
                let entered=entered.clone(); let release=release.clone(); let sends=sends.clone();
                Box::pin(async move {
                    if args[2]=="send" {
                        assert!(args.contains(&"--ai-tag=true".into()));
                        assert!(args.windows(2).any(|p|p[0]=="--open-dingtalk-id" && p[1]=="alice"));
                        let number=sends.fetch_add(1,Ordering::SeqCst)+1;
                        entered.notify_one();
                        let _ = release.acquire().await;
                        Ok(json!({"success":true,"result":{"openTaskId":format!("provider-task-{number}")}}))
                    } else {
                        assert_eq!(args[2],"query-send-status");
                        let number=args.windows(2).find(|p|p[0]=="--open-task-id")
                            .unwrap()[1].strip_prefix("provider-task-").unwrap();
                        Ok(json!({"success":true,"result":{"sendStatus":"SUCCESS","openMessageId":format!("sent-{number}"),"openConversationId":"chat"}}))
                    }
                })
            }}));
            handler.register_stand_in_task_dispatcher();
            // The first Goal read otherwise boots the native fixture inside the
            // send deadline. Require readiness separately, before issuing the MCP call.
            tokio::time::timeout(Duration::from_secs(5),handler.try_ensure_notification_router())
                .await.expect("Native inquiry fixture did not start").unwrap();
            crate::task_runtime::mcp_http::ensure_space_mcp_http_endpoint().await.unwrap();
            let request:ExecutionRequest=serde_json::from_value(json!({"task_id":task_id,"user_id":7,"origin":origin,"runtime_command_id":"ask","runtimeLocalTaskId":task_id,"runtimeDeviceId":"inquiry-device"})).unwrap();
            let config=crate::task_runtime::mcp::stand_in_mcp_client_config(&request).unwrap().unwrap();
            if project {
                assert!(crate::task_runtime::mcp::stand_in_identity(&request).is_none());
                assert!(!config.auto_approve);
            }
            let client=reqwest::Client::new();
            let init=client.post(&config.url).header("Authorization",&config.headers["Authorization"]).header("X-Wework-Mcp-Context",&config.headers["X-Wework-Mcp-Context"]).json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}})).send().await.unwrap();
            let session=init.headers().get("mcp-session-id").unwrap().to_str().unwrap().to_owned();
            let init_body=init.json::<Value>().await.unwrap();
            assert!(init_body["result"]["instructions"].as_str().unwrap().contains("ask_dingtalk"));
            if project {
                let result=client.post(&config.url).header("Authorization",&config.headers["Authorization"])
                    .header("X-Wework-Mcp-Context",&config.headers["X-Wework-Mcp-Context"])
                    .header("mcp-session-id",&session).json(&json!({"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}}))
                    .send().await.unwrap().json::<Value>().await.unwrap();
                let names:Vec<_>=result["result"]["tools"].as_array().unwrap().iter().map(|tool|tool["name"].as_str().unwrap()).collect();
                assert_eq!(names,["find_dingtalk_inquiry_targets","ask_dingtalk","list_dingtalk_inquiries","close_dingtalk_inquiry"]);
            }
            let call=client.post(&config.url).header("Authorization",&config.headers["Authorization"]).header("X-Wework-Mcp-Context",&config.headers["X-Wework-Mcp-Context"]).header("mcp-session-id",&session).json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ask_dingtalk","arguments":{"requestId":"question","source":source,"text":"What changed?"}}}));
            let mut task=tokio::spawn(async move {call.send().await.unwrap().json::<Value>().await.unwrap()});
            tokio::time::timeout(Duration::from_secs(5),async {
                tokio::select! {
                    _ = entered.notified() => {},
                    early = &mut task => panic!("Inquiry finished before sending: {early:?}"),
                }
            }).await.unwrap_or_else(|_| panic!(
                "Inquiry did not reach the provider send (Issue reads: {}, provider sends: {})",
                issue_reads.load(Ordering::SeqCst), sends.load(Ordering::SeqCst)
            ));
            let id=inquiry_id(&task_id,"question");
            assert_eq!(handler.read_inquiry(&id).unwrap()["status"],"submitting");
            handler.poll_connection_observation_sources().await.unwrap();
            assert_eq!(handler.read_inquiry(&id).unwrap()["feedback"][0]["kind"],"candidate");
            release_send.release();
            let response=tokio::time::timeout(Duration::from_secs(5),task).await.unwrap().unwrap();
            assert_ne!(response["result"]["isError"],true,"{response}");
            handler.poll_dingtalk_inquiries(true).await.unwrap();
            let queued=handler.turn_scheduler.lock().unwrap().queued_turns.clone();
            assert_eq!(queued.len(),1,"The actual runtime queue accepts the feedback once");
            assert_eq!(queued[0].local_task_id,task_id);
            assert!(crate::agents::prompt_text(&queued[0].request.prompt).contains("rapid"));
            let opened=handler.read_inquiry(&id).unwrap();
            assert_eq!(opened["status"],"waiting");
            assert_eq!(opened["owning_goal"],goal_identity(&goal));
            assert_eq!(opened["seen_feedback"]["rapid"],"delivered");
            if project {
                let marker=&queued[0].request.extra["dingtalkInquiryFeedback"];
                let command=marker["commandId"].as_str();
                let mut link=handler.store.get_task_summary(&task_id).unwrap();
                handler.validate_automatic_turn(&queued[0]).await.unwrap();
                handler.validate_project_coordinator_request(&queued[0].request).await.unwrap();
                let reads = issue_reads.load(Ordering::SeqCst);
                handler.poll_dingtalk_inquiries(true).await.unwrap();
                assert_eq!(issue_reads.load(Ordering::SeqCst),reads);
                link.status="cancelled".into();
                assert!(handler.validate_dingtalk_feedback_admission(&link,marker,command).is_err());
                link.status="done".into();
                link.runtime_handle["executionRequest"]["user_id"]=json!(8);
                assert!(handler.validate_dingtalk_feedback_admission(&link,marker,command).is_err());
                link.runtime_handle["executionRequest"]["user_id"]=json!(7);
                issue.lock().unwrap()["coordination"]["assignments"][0]["executionId"]=json!(92);
                assert!(handler.validate_dingtalk_feedback_current(&link,marker,command).await.is_err());
                assert_eq!(handler.read_inquiry(&id).unwrap()["status"],"revoked");
                assert_eq!(sends.load(Ordering::SeqCst),1);
                server.abort();
                return;
            }
            // Archiving actually cancels the queued turn, but preserves monitoring
            // and subsequent feedback for the restorable conversation.
            let task_address=json!({"taskId":task_id,"workspacePath":root.path()});
            assert_eq!(handler.archive_task(task_address.clone()).await.unwrap()["accepted"],true);
            handler.poll_dingtalk_inquiries(true).await.unwrap();
            let archived=handler.read_inquiry(&id).unwrap();
            assert_eq!(archived["status"], "archived");
            assert!(handler.turn_scheduler.lock().unwrap().queued_turns.is_empty());
            handler.read_event_observation(&archived,"second-page",true).await.unwrap();
            let pending=handler.read_inquiry(&id).unwrap();
            assert_eq!(feedback_ready(&pending)[0]["event"]["id"],"additional");
            // The same direct message is also delivered by an existing role's
            // permanent subscription. It must never start that role's work.
            let ordinary_role=&settings["roles"][0];
            handler.collect_connection_page(&store,7,&ordinary_role["connections"][0],
                std::slice::from_ref(ordinary_role),
                (vec![feedback_ready(&pending)[0]["event"].clone()],json!({}))).await.unwrap();
            let ordinary_event=store.pending_stand_in_events(7).unwrap().into_iter()
                .find(|event|event["message"]["id"]=="additional" && event["roleIds"]==json!(["default"])).unwrap();
            let snapshot=handler.coordination_rpc("runtime.coordination.snapshot",json!({"contextId":"personal:7","revision":LocalTaskStore::coordination_configuration_version(&settings)})).await.unwrap();
            assert!(!snapshot["events"].as_array().unwrap().iter().any(|event|event["id"]==ordinary_event["id"]));
            assert_eq!(store.stand_in_event(7,ordinary_event["id"].as_str().unwrap()).unwrap()["status"],"handled");
            assert!(store.list_stand_in_work(7,None).unwrap().is_empty());
            handler.read_event_observation(&pending,"third-page",true).await.unwrap();
            handler.poll_dingtalk_inquiries(true).await.unwrap();
            let pending=handler.read_inquiry(&id).unwrap();
            assert_eq!(pending["status"],"archived");
            let remaining: Vec<_> = feedback_ready(&pending).into_iter().map(|item|item["event"]["id"].clone()).collect();
            assert_eq!(remaining, vec![json!("additional"),json!("correction")]);
            assert!(handler.turn_scheduler.lock().unwrap().queued_turns.is_empty());
            assert_eq!(handler.unarchive_task(task_address).await.unwrap()["accepted"],true);
            handler.poll_dingtalk_inquiries(true).await.unwrap();
            let resumed=handler.turn_scheduler.lock().unwrap().queued_turns.clone();
            assert_eq!(resumed.len(),1,"Two follow-up replies are delivered once in the resumed conversation");
            assert_eq!(resumed[0].local_task_id,task_id);
            let prompt=crate::agents::prompt_text(&resumed[0].request.prompt);
            assert!(prompt.contains("additional") && prompt.contains("correction"));
            assert_eq!(handler.read_inquiry(&id).unwrap()["status"],"waiting");
            let mut completed=goal.clone();
            completed["status"]=json!("complete");
            std::fs::write(&native_goal_path,json!({"goal":completed}).to_string()).unwrap();
            handler.sync_runtime_task_goal_from_notification(&task_id,&json!({"method":"thread/goal/updated","params":{"threadId":thread_id,"goal":completed}}));
            handler.poll_dingtalk_inquiries(true).await.unwrap();
            let closed=handler.read_inquiry(&id).unwrap();
            assert_eq!(closed["status"],"closed");
            assert!(event_store::unreferenced(&handler.event_subscription_path()).unwrap()
                .contains(&field(&closed,"observation_id").unwrap().to_owned()));
            let link=handler.local_task_link(&task_id).unwrap();
            let marker=&resumed[0].request.extra["dingtalkInquiryFeedback"];
            assert!(handler.validate_dingtalk_feedback_admission(&link,marker,marker["commandId"].as_str()).is_err());
            handler.poll_connection_observation_sources().await.unwrap();
            assert!(handler.read_inquiry(&id).unwrap()["seen_feedback"]["late"].is_null());
            // A completed Goal is independent of later ordinary exchanges.
            for (request_id, expire) in [("close-question", false), ("expiry-question", true)] {
                let sequence=handler.stored_event_observation(field(&closed,"observation_id").unwrap()).unwrap()["sequence"].as_u64().unwrap();
                let args=json!({"requestId":request_id,"source":source,"text":"Another question"});
                let reply=client.post(&config.url).header("Authorization",&config.headers["Authorization"])
                    .header("X-Wework-Mcp-Context",&config.headers["X-Wework-Mcp-Context"])
                    .header("mcp-session-id",&session)
                    .json(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ask_dingtalk","arguments":args}}))
                    .send().await.unwrap().json::<Value>().await.unwrap();
                assert_ne!(reply["result"]["isError"],true,"{reply}");
                handler.poll_dingtalk_inquiries(true).await.unwrap();
                let next_id=inquiry_id(&task_id,request_id);
                let next=handler.read_inquiry(&next_id).unwrap();
                assert_eq!(next["status"],"waiting");
                assert_eq!(next["after_sequence"],sequence);
                assert!(next["feedback"].as_array().unwrap().is_empty(),"A new question cannot claim already observed feedback from the previous exchange: {next}");
                assert!(next["owning_goal"].is_null());
                assert_eq!(next["expires_at"].as_i64().unwrap()-next["started_at"].as_i64().unwrap(),TTL_MS);
                if expire {
                    handler.update_inquiry(&next_id, |record| {
                        record["expires_at"]=json!(now_ms());
                        Ok(())
                    }).unwrap();
                    handler.poll_dingtalk_inquiries(true).await.unwrap();
                    assert_eq!(handler.read_inquiry(&next_id).unwrap()["status"],"expired");
                } else {
                    let reply=client.post(&config.url).header("Authorization",&config.headers["Authorization"])
                        .header("X-Wework-Mcp-Context",&config.headers["X-Wework-Mcp-Context"])
                        .header("mcp-session-id",&session)
                        .json(&json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"close_dingtalk_inquiry","arguments":{"inquiryId":next_id}}}))
                        .send().await.unwrap().json::<Value>().await.unwrap();
                    assert_ne!(reply["result"]["isError"],true,"{reply}");
                    assert_eq!(handler.read_inquiry(&next_id).unwrap()["status"],"closed");
                }
                assert!(event_store::unreferenced(&handler.event_subscription_path()).unwrap()
                    .contains(&field(&next,"observation_id").unwrap().to_owned()));
                let before=collections.load(Ordering::SeqCst);
                handler.poll_connection_observation_sources().await.unwrap();
                assert_eq!(collections.load(Ordering::SeqCst),before,"Closed or expired inquiries no longer collect their source");
            }
            assert_eq!(sends.load(Ordering::SeqCst),3);
            drop(fixture);
            server.abort();
        });
}

#[test]
fn dingtalk_inquiry_capture_persists_early_and_successive_feedback_before_checkpoint_compaction() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    event_store::update(&path, event_store::Scope::Source("source"), |state| {
        state["observations"]["source"] = json!({"sequence":0,"events":[]});
        state["inquiries"]["ask"] = record("direct", None);
        let observation =
            json!({"sequence":1,"events":[{"sequence":1,"event":event("early",Some("sent"))}]});
        assert!(!capture_inquiries(state, "source", &observation));
        state["observations"]["source"] = json!({"sequence":1,"events":[]});
        Ok(())
    })
    .unwrap();
    event_store::update(
        &path,
        event_store::Scope::Row("inquiries", "ask"),
        |state| {
            let row = &mut state["inquiries"]["ask"];
            apply_receipt(
                row,
                &json!({"openMessageId":"sent","openConversationId":"chat"}),
            )?;
            assert_eq!(feedback_ready(row).len(), 1);
            row["feedback"][0]["delivered"] = json!(true);
            Ok(())
        },
    )
    .unwrap();
    event_store::update(&path,event_store::Scope::Source("source"),|state| {
            let observation = json!({"sequence":3,"events":[{"sequence":2,"event":event("early",Some("sent"))},{"sequence":3,"event":event("later",None)}]});
            assert!(capture_inquiries(state,"source",&observation));
            let row=&state["inquiries"]["ask"];
            assert_eq!(row["status"],"waiting");
            assert_eq!(row["feedback"].as_array().unwrap().len(),2);
            assert_eq!(feedback_ready(row)[0]["event"]["id"],"later");
            Ok(())
        }).unwrap();
    assert!(event_store::unreferenced(&path).unwrap().is_empty());
    event_store::update(
        &path,
        event_store::Scope::Row("inquiries", "ask"),
        |state| {
            state["inquiries"]["ask"]["status"] = json!("closed");
            Ok(())
        },
    )
    .unwrap();
    assert_eq!(event_store::unreferenced(&path).unwrap(), vec!["source"]);
}

#[test]
fn dingtalk_inquiry_direct_ambiguity_and_group_quote_keep_exact_recipient_and_message() {
    let mut state = json!({"inquiries":{"a":record("direct",Some("sent-a")),"b":record("direct",Some("sent-b"))}});
    state["inquiries"]["b"]["task_id"] = json!("other-task");
    let mut outsider = event("foreign", Some("sent-a"));
    outsider["senderId"] = json!("other");
    let observation = json!({"sequence":3,"events":[{"sequence":1,"event":event("unquoted",None)},{"sequence":2,"event":event("quote",Some("sent-b"))},{"sequence":3,"event":outsider}]});
    assert!(capture_inquiries(&mut state, "source", &observation));
    assert!(feedback_ready(&state["inquiries"]["a"]).is_empty());
    assert_eq!(state["inquiries"]["a"]["feedback"][0]["kind"], "ambiguous");
    assert_eq!(
        feedback_ready(&state["inquiries"]["b"])[0]["event"]["id"],
        "quote"
    );
    let mut group = json!({"inquiries":{"g":record("group",Some("sent-b"))}});
    assert!(capture_inquiries(&mut group, "source", &observation));
    assert_eq!(
        group["inquiries"]["g"]["feedback"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        group["inquiries"]["g"]["feedback"][0]["event"]["id"],
        "quote"
    );
}

fn direct_inquiry_fixture() -> Value {
    let mut first = record("direct", Some("first"));
    let mut second = record("direct", None);
    for row in [&mut first, &mut second] {
        row["device_id"] = json!("device");
        row["role_id"] = json!("role");
        row["source"]["profile"] = json!("fixture-profile");
        row["source"]["accountId"] = json!("fixture-account");
    }
    second["task_id"] = json!("other");
    second["send_task_id"] = json!("second-task");
    json!({"inquiries":{"a":first,"b":second}})
}

fn capture_unquoted(state: &mut Value) {
    let observation = json!({"sequence":1,"events":[{"sequence":1,"event":event("answer",None)}]});
    capture_inquiries(state, "source", &observation);
}

#[test]
fn dingtalk_inquiry_ambiguous_feedback_releases_only_on_proven_non_send() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    event_store::update(&path, event_store::Scope::Source("source"), |state| {
        state["inquiries"] = direct_inquiry_fixture()["inquiries"].clone();
        capture_unquoted(state);
        assert_eq!(
            state["inquiries"]["a"]["feedback"][0]["ambiguity_candidates"],
            json!(["a", "b"])
        );
        assert!(feedback_ready(&state["inquiries"]["a"]).is_empty());
        assert_eq!(
            ambiguity::pending_attention(state, 7, "device", now_ms())["ambiguousCount"],
            0
        );
        Ok(())
    })
    .unwrap();
    event_store::update(
        &path,
        event_store::Scope::InquirySource("source"),
        |state| {
            assert!(ambiguity::mark_unsent(
                state,
                "b",
                Some("second-task"),
                "failed",
                "dingtalk_send_failed"
            ));
            Ok(())
        },
    )
    .unwrap();
    event_store::read(
        &path,
        event_store::Scope::InquirySource("source"),
        |state| {
            let first = &state["inquiries"]["a"];
            assert_eq!(first["seen_feedback"]["answer"], "unquoted");
            assert_eq!(feedback_ready(first)[0]["event"]["id"], "answer");
            assert_eq!(state["inquiries"]["b"]["send_outcome"], "not_sent");
            Ok(())
        },
    )
    .unwrap();

    let mut pending = direct_inquiry_fixture();
    pending["inquiries"]["a"]["status"] = json!("receipting");
    pending["inquiries"]["a"]["message_id"] = Value::Null;
    pending["inquiries"]["b"]["status"] = json!("submitting");
    pending["inquiries"]["b"]["send_task_id"] = Value::Null;
    capture_unquoted(&mut pending);
    assert!(!ambiguity::mark_unsent(
        &mut pending,
        "b",
        None,
        "revoked",
        "permission_denied"
    ));
    let first = &mut pending["inquiries"]["a"];
    assert_eq!(first["feedback"][0]["kind"], "candidate");
    assert!(feedback_ready(first).is_empty());
    apply_receipt(
        first,
        &json!({"openMessageId":"first","openConversationId":"chat"}),
    )
    .unwrap();
    assert_eq!(feedback_ready(first)[0]["event"]["id"], "answer");
}

#[test]
fn dingtalk_inquiry_ambiguity_survives_sent_unknown_cancelled_and_expired_competitors() {
    for (status, sent) in [
        ("waiting", true),
        ("unknown", false),
        ("closed", false),
        ("closed", true),
        ("cancelled", false),
        ("expired", false),
    ] {
        let mut state = direct_inquiry_fixture();
        capture_unquoted(&mut state);
        state["inquiries"]["b"]["status"] = json!(status);
        if sent {
            state["inquiries"]["b"]["message_id"] = json!("second");
        }
        if status == "closed" && sent {
            state["inquiries"]["b"]["owning_goal"] =
                goal_identity(&json!({"objective":"Complete inquiry","createdAt":1}));
        }
        if status == "expired" {
            state["inquiries"]["b"]["expires_at"] = json!(0);
        }
        assert!(!ambiguity::mark_unsent(
            &mut state,
            "b",
            Some("second-task"),
            "failed",
            "dingtalk_send_failed"
        ));
        assert!(
            feedback_ready(&state["inquiries"]["a"]).is_empty(),
            "{status}"
        );
        assert_eq!(state["inquiries"]["a"]["feedback"][0]["kind"], "ambiguous");
        assert_eq!(
            ambiguity::pending_attention(&state, 7, "device", now_ms())["ambiguousCount"],
            1
        );
        assert_eq!(
            ambiguity::pending_attention(&state, 8, "device", now_ms())["ambiguousCount"],
            0
        );
        assert_eq!(
            ambiguity::pending_attention(&state, 7, "other-device", now_ms())["ambiguousCount"],
            0
        );
    }
}

#[test]
fn dingtalk_inquiry_goal_close_reconciles_exact_definite_non_send() {
    use futures_util::FutureExt;
    let _test_lock = crate::test_env::lock();
    for send_task_id in [None, Some("second-task")] {
        let root = tempfile::tempdir().unwrap();
        let _env = super::super::super::super::control::tests::EnvGuard::home(
            root.path().to_str().unwrap(),
        );
        let handler = RuntimeWorkRpcHandler::new("device", "unused");
        let goal = json!({"objective":"Complete inquiry","createdAt":1,"status":"complete"});
        let path = handler.event_subscription_path();
        event_store::update(&path, event_store::Scope::Source("source"), |state| {
            state["inquiries"] = direct_inquiry_fixture()["inquiries"].clone();
            let second = &mut state["inquiries"]["b"];
            second["status"] = json!(if send_task_id.is_some() {
                "receipting"
            } else {
                "submitting"
            });
            second["send_task_id"] = json!(send_task_id);
            second["owning_goal"] = goal_identity(&goal);
            capture_unquoted(state);
            assert_eq!(
                state["inquiries"]["a"]["feedback"][0]["ambiguity_candidates"],
                json!(["a", "b"])
            );
            Ok(())
        })
        .unwrap();
        handler
            .close_completed_goal_inquiries("other", &goal)
            .unwrap();
        assert_eq!(handler.read_inquiry("b").unwrap()["status"], "closed");

        // The exact failure arrives after Goal closure. A failure for a
        // different provider receipt cannot remove the competing inquiry.
        handler
            .mark_inquiry_unsent(
                "source",
                "b",
                Some("different-task"),
                "failed",
                "dingtalk_send_failed",
            )
            .unwrap();
        assert!(handler.read_inquiry("b").unwrap()["send_outcome"].is_null());
        assert!(feedback_ready(&handler.read_inquiry("a").unwrap()).is_empty());
        assert!(handler
            .connection_observation_wakeup
            .notified()
            .now_or_never()
            .is_none());

        handler
            .mark_inquiry_unsent(
                "source",
                "b",
                send_task_id,
                "failed",
                "dingtalk_send_failed",
            )
            .unwrap();
        assert!(handler
            .connection_observation_wakeup
            .notified()
            .now_or_never()
            .is_some());
        let closed = handler.read_inquiry("b").unwrap();
        assert_eq!(closed["status"], "closed");
        assert_eq!(closed["send_outcome"], "not_sent");
        assert_eq!(closed["error_code"], "dingtalk_send_failed");
        assert!(closed["feedback"].as_array().unwrap().is_empty());
        let ready = feedback_ready(&handler.read_inquiry("a").unwrap());
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0]["event"]["id"], "answer");
        assert_eq!(
            handler.dingtalk_pending_feedback_attention(7).unwrap()["ambiguousCount"],
            0
        );

        // Repeating the same definite failure cannot duplicate the delivery.
        handler
            .mark_inquiry_unsent(
                "source",
                "b",
                send_task_id,
                "failed",
                "dingtalk_send_failed",
            )
            .unwrap();
        assert!(handler
            .connection_observation_wakeup
            .notified()
            .now_or_never()
            .is_none());
        event_store::update(&path, event_store::Scope::InquirySource("source"), |state| {
            let ordinary = json!({"source":state["inquiries"]["a"]["source"],"message":event("answer",None),"roleIds":["role"]});
            assert_eq!(intake::claim_nonquoted(state, &ordinary)?, InquiryIntake::Claimed);
            assert_eq!(feedback_ready(&state["inquiries"]["a"]).len(), 1);
            Ok(())
        })
        .unwrap();
    }
}

#[test]
fn dingtalk_inquiry_ambiguity_claims_ordinary_input_and_releases_to_one_inquiry_on_failure() {
    let state = direct_inquiry_fixture();
    let message = event("answer", None);
    let ordinary =
        json!({"source":state["inquiries"]["a"]["source"],"message":message,"roleIds":["role"]});
    // Both collector orderings preserve the same historical attribution set.
    for capture_first in [false, true] {
        let mut state = state.clone();
        if capture_first {
            capture_unquoted(&mut state);
        }
        assert_eq!(
            intake::claim_nonquoted(&mut state, &ordinary).unwrap(),
            InquiryIntake::Claimed
        );
        ambiguity::mark_unsent(
            &mut state,
            "b",
            Some("second-task"),
            "failed",
            "dingtalk_send_failed",
        );
        if !capture_first {
            capture_unquoted(&mut state);
        }
        assert_eq!(
            state["inquiries"]["a"]["seen_feedback"]["answer"],
            "unquoted"
        );
        assert_eq!(feedback_ready(&state["inquiries"]["a"]).len(), 1);
    }

    let mut pending = direct_inquiry_fixture();
    pending["inquiries"]["a"]["message_id"] = Value::Null;
    pending["inquiries"]["a"]["conversation_id"] = Value::Null;
    pending["inquiries"]["a"]["status"] = json!("receipting");
    pending["inquiries"]["a"]["send_task_id"] = json!("first-task");
    assert_eq!(
        intake::claim_nonquoted(&mut pending, &ordinary).unwrap(),
        InquiryIntake::AwaitingReceipt
    );
    for (id, send_task_id) in [("a", "first-task"), ("b", "second-task")] {
        ambiguity::mark_unsent(
            &mut pending,
            id,
            Some(send_task_id),
            "failed",
            "dingtalk_send_failed",
        );
    }
    assert_eq!(
        intake::claim_nonquoted(&mut pending, &ordinary).unwrap(),
        InquiryIntake::Ordinary
    );
}

#[test]
fn dingtalk_inquiry_direct_channel_claim_is_independent_of_role_and_receipt_order() {
    for capture_first in [false, true] {
        for has_receipt in [false, true] {
            let mut state = direct_inquiry_fixture();
            state["inquiries"].as_object_mut().unwrap().remove("b");
            if !has_receipt {
                state["inquiries"]["a"]["message_id"] = Value::Null;
                state["inquiries"]["a"]["conversation_id"] = Value::Null;
                state["inquiries"]["a"]["status"] = json!("receipting");
                state["inquiries"]["a"]["send_task_id"] = json!("first-task");
            }
            if capture_first {
                capture_unquoted(&mut state);
            }
            let mut ordinary = json!({"source":state["inquiries"]["a"]["source"],"message":event("answer",None),"roleIds":["unrelated-role"]});
            assert_eq!(
                intake::claim_nonquoted(&mut state, &ordinary).unwrap(),
                if has_receipt {
                    InquiryIntake::Claimed
                } else {
                    InquiryIntake::AwaitingReceipt
                }
            );
            if !has_receipt {
                let mut failed = state.clone();
                assert!(!ambiguity::mark_unsent(
                    &mut failed,
                    "a",
                    Some("first-task"),
                    "failed",
                    "dingtalk_send_failed"
                ));
                assert_eq!(
                    intake::claim_nonquoted(&mut failed, &ordinary).unwrap(),
                    InquiryIntake::Ordinary
                );
                apply_receipt(
                    &mut state["inquiries"]["a"],
                    &json!({"openMessageId":"first","openConversationId":"chat"}),
                )
                .unwrap();
            }
            if !capture_first {
                capture_unquoted(&mut state);
            }
            assert_eq!(
                intake::claim_nonquoted(&mut state, &ordinary).unwrap(),
                InquiryIntake::Claimed
            );
            assert_eq!(feedback_ready(&state["inquiries"]["a"]).len(), 1);
            ordinary["source"]["accountId"] = json!("other-account");
            assert_eq!(
                intake::claim_nonquoted(&mut state, &ordinary).unwrap(),
                InquiryIntake::Ordinary
            );
        }
    }
}

#[test]
fn dingtalk_inquiry_pending_attention_counts_deleted_only_with_feedback() {
    let mut state = direct_inquiry_fixture();
    state["inquiries"]["a"]["status"] = json!("deleted");
    assert_eq!(
        ambiguity::pending_attention(&state, 7, "device", now_ms())["deletedCount"],
        0
    );
    remember_feedback(
        &mut state["inquiries"]["a"],
        &event("answer", Some("first")),
        "quoted",
    );
    assert_eq!(
        ambiguity::pending_attention(&state, 7, "device", now_ms())["deletedCount"],
        1
    );
    state["inquiries"]["a"]["expires_at"] = json!(0);
    assert_eq!(
        ambiguity::pending_attention(&state, 7, "device", now_ms())["deletedCount"],
        0
    );
}

#[test]
fn dingtalk_inquiry_collector_identity_ignores_only_contact_display_name() {
    use wegent_protocol::connection_events::observation_identity;
    let source = json!({
        "providerId":DINGTALK_PROVIDER,"profile":"tenant:owner","accountId":"account",
        "kind":"group","id":"chat","name":"Former name","inquiryScope":true,
        "inquiryOwner":7,"inquiryRecipientId":"alice","collectionKey":"all-messages",
        "enabledAfter":"2026-12-02T00:00:00Z","policy":{"automatic":false}
    });
    let identity = |source: &Value| observation_identity(&inquiry_collector_source(source));
    let mut renamed = source.clone();
    renamed["name"] = json!("New name");
    assert_eq!(identity(&source), identity(&renamed));
    // Generic observation sharing still includes its original resource name.
    assert_ne!(
        observation_identity(&source),
        observation_identity(&renamed)
    );
    for field in [
        "providerId",
        "profile",
        "accountId",
        "kind",
        "id",
        "inquiryOwner",
        "inquiryRecipientId",
        "collectionKey",
        "inquiryScope",
    ] {
        let mut changed = source.clone();
        changed[field] = json!("other");
        assert_ne!(identity(&source), identity(&changed), "{field}");
    }
}
