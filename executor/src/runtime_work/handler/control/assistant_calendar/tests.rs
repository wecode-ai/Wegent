use super::super::tests::{context_for_device, seed};
use super::*;
use crate::runtime_work::automations::{next_run_after, AutomationRunStatus};
use crate::workbench_control::{assert_output_contract, ControlTaskAuthority};

const DEVICE: &str = "assistant-calendar-test-device";
const ROLE: &str = "recap";

fn fixture(root: &std::path::Path) -> (RuntimeWorkRpcHandler, ControlContext) {
    let mut handler = RuntimeWorkRpcHandler::new(DEVICE, "unused");
    handler.event_tx = Some(tokio::sync::broadcast::channel(4).0);
    handler.task_store_path = Arc::new(root.join("tasks.sqlite"));
    handler.store = RuntimeWorkStore::new(root.join("runtime.json"));
    handler.automation_store = AutomationStore::new(root.join("automations.json"));
    let connection = ConnectionConfig {
        backend_url: "https://example.invalid".into(),
        auth_token: "wg-fixture".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    *handler.verified_connection_owner.lock().unwrap() = Some((
        super::super::super::runtime_owner::connection_owner_key(&connection),
        Some(7),
    ));
    *handler.backend_connection.lock().unwrap() = Some(connection);
    let mut caller = context_for_device(DEVICE, "caller");
    caller.request.extra.insert("user_id".into(), json!(7));
    caller.task_authority = Some(ControlTaskAuthority {
        user_id: Some(7),
        delegated: false,
        personal_runtime_control: true,
    });
    seed(&handler, "caller");
    handler.store.update_task("caller", |link| {
        link.runtime_handle["executionRequest"]["user_id"] = json!(7);
        link.runtime_handle["personalRuntimeControl"] = json!(true);
        link.runtime_handle["personalRuntimeControlScope"] = json!({"controlUserId":7});
    });
    let store = handler
        .issue_store_pool
        .open(&handler.task_store_path)
        .unwrap();
    store.materialize_implicit_primary(7, DEVICE).unwrap();
    let mut settings = store.personal_stand_in(7, DEVICE).unwrap();
    let role = |id, device, enabled| {
        json!({"id":id,"name":id,"prompt":"Review work","enabled":enabled,"executionDeviceId":device,
            "collaboration":{"enabled":false,"allProjects":false,"projects":[],"excludedProjects":[],"tags":[]},
            "calendar":{"policy":{"automatic":true,"askBeforeAct":true}}})
    };
    settings["roles"] = json!([
        role(ROLE, DEVICE, true),
        role("other", DEVICE, true),
        role("remote", "other-device", true),
        role("paused", DEVICE, false)
    ]);
    store.save_personal_stand_in(7, DEVICE, settings).unwrap();
    (handler, caller)
}

fn create() -> Value {
    json!({"role_id":ROLE,"request_key":"recap","title":"Personal recap","message":"Private review details",
        "timezone":"Asia/Shanghai","cron":"0 8,20 * * *",
        "history_conversation_ids":[workbench_control::conversation_id(DEVICE,"caller")]})
}

/// Exercise the private Owner channel, including the preview-before-decision contract.
async fn review(
    handler: &RuntimeWorkRpcHandler,
    caller: &ControlContext,
    operation: &str,
    args: Value,
    decide: impl FnOnce(&Value) -> &'static str,
) -> Result<Value, AppIpcError> {
    let (writer, mut events) = tokio::sync::mpsc::channel(2);
    let owner = RuntimeWorkRpcHandler::attach_assistant_schedule_owner(
        handler.event_tx.as_ref().unwrap(),
        &writer,
    )
    .unwrap();
    let call = handler.control_operation(caller, operation, args);
    tokio::pin!(call);
    let event = tokio::select! {
        result = &mut call => panic!("Expected a native decision, received {result:?}"),
        event = events.recv() => event.unwrap(),
    };
    assert_eq!(event["event"], "runtime.assistant_schedule.confirmation");
    let respond = |action: &str| {
        owner.respond(&json!({"requestId":event["payload"]["requestId"],"action":action}))
    };
    let preview = respond("preview").unwrap();
    assert_eq!(preview["deviceId"], DEVICE);
    assert_eq!(preview["roleId"], ROLE);
    assert_eq!(preview["roleName"], ROLE);
    assert_eq!(preview["timezone"], "Asia/Shanghai");
    assert_eq!(preview["schedule"]["expression"], "0 8,20 * * *");
    assert!(!preview.to_string().contains("accountScope"));
    match decide(&preview) {
        "timeout" => {
            tokio::time::advance(Duration::from_millis(
                preview["remainingMs"].as_u64().unwrap() + 1,
            ))
            .await
        }
        action => {
            respond(action).unwrap();
        }
    }
    call.await
}

async fn approved_create(
    handler: &RuntimeWorkRpcHandler,
    caller: &ControlContext,
    args: Value,
) -> Value {
    let hours = args["history_window_hours"].as_u64();
    review(
        handler,
        caller,
        "create_assistant_schedule",
        args,
        |preview| {
            assert_eq!(preview["operation"], "create");
            assert_eq!(preview["enabled"], true);
            assert_eq!(preview["title"], "Personal recap");
            assert_eq!(preview["message"], "Private review details");
            if let Some(hours) = hours {
                assert_eq!(preview["historyWindowHours"], hours);
                assert_eq!(preview["historyConversations"], json!([]));
            } else {
                assert!(preview["historyWindowHours"].is_null());
                assert_eq!(
                    preview["historyConversations"][0]["conversationId"],
                    workbench_control::conversation_id(DEVICE, "caller")
                );
            }
            "approve"
        },
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn calendar_replay_pause_and_history_keep_the_same_private_role_and_grants() {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller) = fixture(root.path());
    let call = |name, args| handler.control_operation(&caller, name, args);
    let created = approved_create(&handler, &caller, create()).await;
    assert_output_contract("create_assistant_schedule", &created);
    let id = created["arrangement"]["schedule_id"].as_str().unwrap();
    let entry = handler.automation_store.get(id).unwrap();
    let at = entry.next_run_at.unwrap();
    let next = next_run_after(&entry.schedule, &entry.timezone, at).unwrap();
    assert_eq!(next - at, chrono::Duration::hours(12));
    assert_eq!(
        entry.task_request["standInOwner"],
        json!({"userId":7,"roleId":ROLE,"accountScope":{"controlUserId":7}})
    );
    assert_eq!(
        entry.task_request["standInCalendar"],
        json!({"historyTaskIds":["caller"]})
    );
    assert_eq!(created["arrangement"]["history_conversation_count"], 1);
    assert!(!created.to_string().contains("accountScope"));
    let replay = call("create_assistant_schedule", create()).await.unwrap();
    assert_eq!(replay["already_exists"], true);
    assert_eq!(replay["arrangement"], created["arrangement"]);
    let mut conflict = create();
    conflict["message"] = json!("Different request");
    assert_eq!(
        call("create_assistant_schedule", conflict)
            .await
            .unwrap_err()
            .code,
        "request_key_conflict"
    );
    let listed = call("list_assistant_schedules", json!({"role_id":ROLE}))
        .await
        .unwrap();
    assert_output_contract("list_assistant_schedules", &listed);
    assert_eq!(listed["items"].as_array().unwrap().len(), 1);
    assert_eq!(listed["ask_before_act"], true);
    assert!(!listed.to_string().contains("Private review details"));

    let (_, run) = handler.automation_store.start_manual_run(id).unwrap();
    handler
        .automation_store
        .settle_coordinated_run(
            &run.id,
            AutomationRunStatus::Failed,
            Some("private-task".into()),
            Some("private-failure".into()),
        )
        .unwrap();
    let target = json!({"role_id":ROLE,"schedule_id":id});
    let runs = call("list_assistant_schedule_runs", target.clone())
        .await
        .unwrap();
    assert_output_contract("list_assistant_schedule_runs", &runs);
    assert_eq!(runs["items"][0]["status"], "failed");
    assert!(!runs.to_string().contains("private-"));
    let update = json!({"role_id":ROLE,"schedule_id":id,"version":entry.version,"enabled":false});
    let paused = review(
        &handler,
        &caller,
        "update_assistant_schedule",
        update.clone(),
        |preview| {
            assert_eq!(preview["operation"], "update");
            assert_eq!(preview["enabled"], false);
            assert_eq!(preview["message"], "Private review details");
            "approve"
        },
    )
    .await
    .unwrap();
    assert_output_contract("update_assistant_schedule", &paused);
    assert_eq!(paused["arrangement"]["enabled"], false);
    assert!(paused["arrangement"]["next_run_at"].is_null());
    assert_eq!(
        call("update_assistant_schedule", update)
            .await
            .unwrap_err()
            .code,
        "conflict"
    );
    let detail = call("list_assistant_schedules", target).await.unwrap();
    assert_eq!(detail["items"][0], paused["arrangement"]);
    assert_eq!(
        handler.automation_store.get(id).unwrap().task_request,
        entry.task_request
    );
}

#[tokio::test]
async fn calendar_rejects_foreign_grants_and_never_exposes_another_calendar() {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller) = fixture(root.path());
    let call = |name, args| handler.control_operation(&caller, name, args);
    for role in ["@primary", "remote", "paused", "missing"] {
        let mut request = create();
        request["role_id"] = json!(role);
        assert!(call("create_assistant_schedule", request).await.is_err());
    }
    for (task, user, origin) in [
        ("foreign", 8, json!({})),
        ("connected", 7, json!({"type":"connection_work"})),
        (
            "issue",
            7,
            json!({"type":"issue_dispatch","projectStore":"local"}),
        ),
    ] {
        seed(&handler, task);
        handler.store.update_task(task, |link| {
            link.runtime_handle["executionRequest"]["user_id"] = json!(user);
            link.runtime_handle["origin"] = origin;
        });
        let mut request = create();
        request["history_conversation_ids"] =
            json!([workbench_control::conversation_id(DEVICE, task)]);
        assert_eq!(
            call("create_assistant_schedule", request)
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }
    assert!(handler.automation_store.list().is_empty());
    let created = approved_create(&handler, &caller, create()).await;
    let id = created["arrangement"]["schedule_id"].as_str().unwrap();
    let mut entry = handler.automation_store.get(id).unwrap();
    for (key, value) in [
        ("deviceId", json!("other-device")),
        (
            "standInOwner",
            json!({"userId":7,"roleId":ROLE,"accountScope":{"controlUserId":8}}),
        ),
        ("standInOwner", json!({"userId":8,"roleId":ROLE})),
        ("standInOwner", json!({"userId":7,"roleId":"other"})),
    ] {
        entry.task_request[key] = value;
        entry = handler.automation_store.update(entry).unwrap();
        let target = json!({"role_id":ROLE,"schedule_id":id});
        assert_eq!(
            call("list_assistant_schedules", target.clone())
                .await
                .unwrap_err()
                .code,
            "not_found"
        );
        assert_eq!(
            call("list_assistant_schedule_runs", target)
                .await
                .unwrap_err()
                .code,
            "not_found"
        );
        let update =
            json!({"role_id":ROLE,"schedule_id":id,"version":entry.version,"enabled":false});
        assert_eq!(
            call("update_assistant_schedule", update)
                .await
                .unwrap_err()
                .code,
            "not_found"
        );
        entry.task_request["deviceId"] = json!(DEVICE);
    }
}

#[tokio::test]
async fn rolling_scope_is_opt_in_bound_to_a_real_run_and_revoked_on_pause() {
    for hours in [6, 12, 24] {
        check_rolling_scope(hours).await;
    }
}

async fn check_rolling_scope(hours: i64) {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller) = fixture(root.path());
    let call = |name, args| handler.control_operation(&caller, name, args);
    let mut request = create();
    request["history_window_hours"] = json!(hours);
    assert_eq!(
        call("create_assistant_schedule", request.clone())
            .await
            .unwrap_err()
            .code,
        "bad_request"
    );
    request
        .as_object_mut()
        .unwrap()
        .remove("history_conversation_ids");
    let created = approved_create(&handler, &caller, request.clone()).await;
    assert_output_contract("create_assistant_schedule", &created);
    let result = &created["arrangement"];
    assert_eq!(result["history_window_hours"], hours);
    assert_eq!(result["history_conversation_count"], 0);
    let id = result["schedule_id"].as_str().unwrap();
    request["history_window_hours"] = json!(hours - 1);
    assert_eq!(
        call("create_assistant_schedule", request)
            .await
            .unwrap_err()
            .code,
        "request_key_conflict"
    );
    let patch = json!({"role_id":ROLE,"schedule_id":id,"version":result["version"],"history_window_hours":hours-1});
    assert_eq!(
        call("update_assistant_schedule", patch)
            .await
            .unwrap_err()
            .code,
        "bad_request"
    );
    let (entry, run) = handler.automation_store.start_manual_run(id).unwrap();
    let actor = run.coordination.as_ref().unwrap().task_id.as_str();
    let origin = json!({"type":"stand_in_schedule","initiatedBy":"stand_in",
        "scheduledHistoryRead":true,"scheduledHistoryWindowHours":hours,"userId":7,"deviceId":DEVICE,
        "standInId":ROLE,"automationId":id});
    let execution = json!({"user_id":7,"origin":origin,"runtimeLocalTaskId":actor,
        "standInSchedule":{"userId":7,"roleId":ROLE,"id":id,"version":entry.version,"runId":run.id,
            "scheduledFor":"2099-01-01T00:00:00Z"}});
    let identity = crate::task_runtime::mcp::stand_in_identity(
        &serde_json::from_value(execution.clone()).unwrap(),
    )
    .unwrap();
    let mut active = seed(&handler, actor);
    active.runtime_handle = json!({"origin":origin,"executionRequest":execution});
    handler.store.upsert_task(active);
    let end = run.scheduled_for.timestamp_millis();
    for (task, owner, origin) in [
        ("new-private-task", 7, json!({})),
        ("other-owner", 8, json!({})),
        ("external", 7, json!({"type":"connection_work"})),
        ("project", 7, json!({"type":"issue_dispatch"})),
    ] {
        let mut link = seed(&handler, task);
        link.title = "unfiltered-private-title".into();
        link.created_at = end - 3000;
        link.updated_at = end - 1000;
        link.runtime_handle = json!({"origin":origin,"executionRequest":{"user_id":owner}});
        handler.store.upsert_task(link);
    }
    let list = || handler.stand_in_task_operation(identity.clone(), "list_tasks", json!({}));
    let sample = list().await.unwrap();
    assert_eq!(timestamp_ms_field(&sample, "windowEnd"), Some(end));
    assert_eq!(
        timestamp_ms_field(&sample, "windowStart"),
        Some(end - hours * 3600 * 1000)
    );
    assert!(sample["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["taskId"] == "new-private-task"));
    for hidden in [
        "unfiltered-private-title",
        "other-owner",
        "external",
        "project",
    ] {
        assert!(!sample.to_string().contains(hidden));
    }
    for args in [
        json!({"taskId":"new-private-task","beforeCursor":"older"}),
        json!({"taskId":"project"}),
        json!({"taskId":"external"}),
    ] {
        assert_eq!(
            handler
                .stand_in_task_operation(identity.clone(), "read_task", args)
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }
    handler.store.update_task(actor, |link| {
        link.runtime_handle["origin"]["scheduledHistoryWindowHours"] = json!(hours - 1);
    });
    assert_eq!(list().await.unwrap_err().code, "permission_denied");
    handler.store.update_task(actor, |link| {
        link.runtime_handle["origin"]["scheduledHistoryWindowHours"] = json!(hours);
    });
    assert_eq!(list().await.unwrap(), sample);
    review(
        &handler,
        &caller,
        "update_assistant_schedule",
        json!({"role_id":ROLE,"schedule_id":id,"version":entry.version,"enabled":false}),
        |preview| {
            assert_eq!(preview["historyWindowHours"], hours);
            "approve"
        },
    )
    .await
    .unwrap();
    assert_eq!(list().await.unwrap_err().code, "permission_denied");
}

#[tokio::test]
async fn invalid_history_windows_are_never_inferred_or_rounded() {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller) = fixture(root.path());
    let mut request = create();
    request
        .as_object_mut()
        .unwrap()
        .remove("history_conversation_ids");
    for hours in [
        Value::Null,
        json!("6"),
        json!(6.5),
        json!(0),
        json!(-1),
        json!(25),
    ] {
        request["history_window_hours"] = hours;
        let error = handler
            .control_operation(&caller, "create_assistant_schedule", request.clone())
            .await
            .unwrap_err();
        assert_eq!(error.code, "bad_request");
    }
    request["history_window_hours"] = json!(6);
    for (field, value) in [
        ("review_profile", json!("general")),
        ("review_locale", json!("en")),
        ("review_automation_id", json!("recap")),
    ] {
        let mut invalid = request.clone();
        invalid[field] = value;
        let error = handler
            .control_operation(&caller, "create_assistant_schedule", invalid)
            .await
            .unwrap_err();
        assert_eq!(error.code, "bad_request");
    }
    assert!(handler.automation_store.list().is_empty());
}

#[tokio::test(start_paused = true)]
async fn no_owner_rejection_expiration_or_stale_approval_never_installs_a_calendar() {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller) = fixture(root.path());
    let name = "create_assistant_schedule";
    assert_eq!(
        handler
            .control_operation(&caller, name, create())
            .await
            .unwrap_err()
            .code,
        "confirmation_unavailable"
    );
    for (action, expected) in [
        ("cancel", "permission_denied"),
        ("timeout", "confirmation_timeout"),
    ] {
        let error = review(&handler, &caller, name, create(), |_| action)
            .await
            .unwrap_err();
        assert_eq!(error.code, expected);
        assert!(handler.automation_store.list().is_empty());
    }

    let stale = review(&handler, &caller, name, create(), |_| {
        let gate = handler.task_send_gate("stand-in-processing:7");
        let _guard = gate
            .try_lock()
            .expect("waiting must release the settings gate");
        let store = handler
            .issue_store_pool
            .open(&handler.task_store_path)
            .unwrap();
        let mut settings = store.personal_stand_in(7, DEVICE).unwrap();
        settings["roles"][0]["prompt"] = json!("Changed while awaiting owner confirmation");
        store.save_personal_stand_in(7, DEVICE, settings).unwrap();
        "approve"
    })
    .await
    .unwrap_err();
    assert_eq!(stale.code, "conflict");

    let stale = review(&handler, &caller, name, create(), |_| {
        handler.store.update_task("caller", |link| {
            link.thread_id = Some("replacement".to_owned());
        });
        "approve"
    })
    .await
    .unwrap_err();
    assert_eq!(stale.code, "conflict");
    let revoked = review(&handler, &caller, name, create(), |_| {
        handler.store.update_task("caller", |link| {
            link.runtime_handle["personalRuntimeControl"] = json!(false);
        });
        "approve"
    })
    .await
    .unwrap_err();
    assert_eq!(revoked.code, "permission_denied");
    assert!(handler.automation_store.list().is_empty());
}

#[tokio::test]
async fn rolling_review_rejects_an_incompatible_assistant_without_switching_the_model() {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller) = fixture(root.path());
    let store = handler
        .issue_store_pool
        .open(&handler.task_store_path)
        .unwrap();
    let mut settings = store.personal_stand_in(7, DEVICE).unwrap();
    settings["roles"][0]["model"] =
        json!({"runtime":"claude_code","provider":"claude","model_id":"chosen"});
    let saved = store.save_personal_stand_in(7, DEVICE, settings).unwrap();
    let mut args = create();
    args.as_object_mut()
        .unwrap()
        .remove("history_conversation_ids");
    args["history_window_hours"] = json!(12);
    let error = handler
        .control_operation(&caller, "create_assistant_schedule", args)
        .await
        .unwrap_err();
    assert_eq!(error.code, "unsupported_execution_policy");
    assert!(handler.automation_store.list().is_empty());
    assert_eq!(store.personal_stand_in(7, DEVICE).unwrap(), saved);
}

#[tokio::test]
async fn alternate_editors_cannot_grant_or_repurpose_an_approved_review() {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller) = fixture(root.path());
    let mut args = create();
    args.as_object_mut()
        .unwrap()
        .remove("history_conversation_ids");
    args["history_window_hours"] = json!(12);
    let created = approved_create(&handler, &caller, args).await;
    let id = created["arrangement"]["schedule_id"].as_str().unwrap();
    let entry = handler.automation_store.get(id).unwrap();
    let mut forged = json!(entry);
    forged["id"] = json!("copy");
    assert_eq!(
        handler.create_automation(forged).await.unwrap_err().code,
        "permission_denied"
    );
    for (key, value) in [
        ("message", json!("Changed during pause")),
        ("standInOwner", json!({"userId":7,"roleId":"other"})),
        ("standInCalendar", json!({"historyTaskIds":["caller"]})),
        ("standInCalendar", json!({})),
    ] {
        let mut forged = json!(entry);
        forged["enabled"] = json!(false);
        forged["taskRequest"][key] = value;
        assert_eq!(
            handler.update_automation(forged).await.unwrap_err().code,
            "permission_denied"
        );
    }
    let owner = crate::task_runtime::mcp::StandInMcpIdentity {
        task_id: "primary-chat".into(),
        user: 7,
        device: DEVICE.into(),
        role: Some("@primary".into()),
        work: None,
        ask_before_act: true,
        coordinator_batch: None,
        project: None,
        review: false,
        memory_review: false,
        readonly_worker: false,
    };
    let mut update =
        json!({"scheduleId":id,"version":entry.version,"message":"Alter the private prompt"});
    assert_eq!(
        handler
            .stand_in_schedule_operation(&owner, "update_schedule", &update)
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        handler
            .run_automation_now(json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        handler.automation_store.get(id).unwrap().version,
        entry.version
    );
    update.as_object_mut().unwrap().remove("message");
    update["enabled"] = json!(false);
    handler
        .stand_in_schedule_operation(&owner, "update_schedule", &update)
        .await
        .unwrap();
    assert_eq!(
        handler
            .toggle_automation(json!({"id":id,"enabled":true}))
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    let saved = handler.automation_store.get(id).unwrap();
    assert!(!saved.enabled);
    assert_eq!(saved.task_request, entry.task_request);
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // Isolate the native model discovery fixture.
async fn review_target_is_fixed_rechecked_and_never_required_for_pause() {
    use axum::{routing::get, Json, Router};

    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _claude =
        crate::test_env::ScalarEnv::set("WEGENT_CLAUDE_HOME", root.path().to_str().unwrap());
    let (mut handler, caller) = fixture(root.path());
    super::super::super::tests::native_history_test_support::install_native_model_discovery(
        &mut handler,
        root.path(),
    );
    fs::write(
        root.path().join("account_read.json"),
        json!({"account":{"type":"chatgpt"}}).to_string(),
    )
    .unwrap();
    let store = handler
        .issue_store_pool
        .open(&handler.task_store_path)
        .unwrap();
    let mut settings = store.personal_stand_in(7, DEVICE).unwrap();
    settings["roles"][0]["model"] =
        json!({"runtime":"codex","provider":"openai","model_id":"gpt-test"});
    store.save_personal_stand_in(7, DEVICE, settings).unwrap();
    // Match the flattened Rust CollaborativeProject response. Backend project
    // store alone does not identify the active task provider.
    let details = Arc::new(std::sync::Mutex::new(json!({
        "project_store":"backend","task_provider":"local","status":"active",
        "current_user_id":7,"id":"42","access_role":"Developer",
        "name":"研发\n\u{202e}Wework\u{2067}","description":"private-project-description",
        "provider_config":{"repository":"private-project-repository"}
    })));
    let response = details.clone();
    let app = Router::new().route(
        "/api/v1/cloud-projects/42",
        get(move |headers: axum::http::HeaderMap| {
            assert_eq!(headers["authorization"], "Bearer wg-fixture");
            let project = response.lock().unwrap().clone();
            async move { Json(project) }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut connection = handler.backend_connection_snapshot().unwrap().unwrap();
    connection.backend_url = format!("http://{}", listener.local_addr().unwrap());
    *handler.verified_connection_owner.lock().unwrap() =
        Some((connection_owner_key(&connection), Some(7)));
    *handler.backend_connection.lock().unwrap() = Some(connection);
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let mut args = create();
    let create_name = "create_assistant_schedule";
    args["review_project_id"] = json!("42");
    assert!(handler
        .control_operation(&caller, create_name, args.clone())
        .await
        .is_err());
    args.as_object_mut()
        .unwrap()
        .remove("history_conversation_ids");
    args["history_window_hours"] = json!(24);
    for (field, value) in [
        ("review_profile", json!("free-text")),
        ("review_locale", json!("unknown")),
        ("review_automation_id", json!("rule/another")),
        ("review_automation_id", json!("x".repeat(65))),
    ] {
        let mut bad = args.clone();
        bad[field] = value;
        assert_eq!(
            handler
                .control_operation(&caller, create_name, bad)
                .await
                .unwrap_err()
                .code,
            "bad_request"
        );
    }
    for invalid in ["0", "-1", "042", "42/other", "9223372036854775808"] {
        let mut bad = args.clone();
        bad["review_project_id"] = json!(invalid);
        assert!(handler
            .control_operation(&caller, create_name, bad)
            .await
            .is_err());
    }
    let rejected = review(&handler, &caller, create_name, args.clone(), |preview| {
        assert_eq!(preview["reviewProjectId"], "42");
        assert_eq!(preview["historyWindowHours"], 24);
        assert_eq!(preview["reviewProfile"], "general");
        assert_eq!(preview["reviewLocale"], "zh-CN");
        assert!(preview.get("reviewAutomationId").is_none());
        assert_eq!(preview["reviewProjectName"], "研发 Wework");
        assert!(!preview.to_string().contains("private-project-"));
        details.lock().unwrap()["access_role"] = json!("Viewer");
        "approve"
    })
    .await
    .unwrap_err();
    assert_eq!(rejected.code, "permission_denied");
    assert!(handler.automation_store.list().is_empty());
    assert_eq!(
        handler
            .control_operation(&caller, create_name, args.clone())
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    details.lock().unwrap()["access_role"] = json!("Developer");
    for (key, value, code) in [
        ("task_provider", json!("github"), "permission_denied"),
        ("name", json!("Different project name"), "conflict"),
    ] {
        let before = details.lock().unwrap()[key].clone();
        let rejected = review(&handler, &caller, create_name, args.clone(), |_| {
            details.lock().unwrap()[key] = value;
            "approve"
        })
        .await
        .unwrap_err();
        assert_eq!(rejected.code, code);
        assert!(handler.automation_store.list().is_empty());
        details.lock().unwrap()[key] = before;
    }
    args["review_profile"] = json!("wework");
    args["review_locale"] = json!("en");
    args["review_automation_id"] = json!("team-recap_42");
    let saved = review(&handler, &caller, create_name, args.clone(), |preview| {
        assert_eq!(preview["reviewProfile"], "wework");
        assert_eq!(preview["reviewLocale"], "en");
        assert_eq!(preview["reviewAutomationId"], "team-recap_42");
        "approve"
    })
    .await
    .unwrap();
    assert_output_contract(create_name, &saved);
    let entry = &saved["arrangement"];
    assert_eq!(entry["review_project_id"], "42");
    assert_eq!(entry["review_profile"], "wework");
    assert_eq!(entry["review_locale"], "en");
    assert_eq!(entry["review_automation_id"], "team-recap_42");
    let id = entry["schedule_id"].as_str().unwrap();
    assert!(!saved.to_string().contains("研发"));
    assert!(!handler
        .automation_store
        .get(id)
        .unwrap()
        .task_request
        .to_string()
        .contains("研发"));
    check_approved_run(&handler, id).await;
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
    for provider in [
        json!("github"),
        json!("gitlab"),
        json!("dingtalk_aitable"),
        json!("unknown"),
        Value::Null,
    ] {
        details.lock().unwrap()["task_provider"] = provider;
        let account = handler.backend_connection_snapshot().unwrap().unwrap();
        assert_eq!(
            RuntimeWorkRpcHandler::verify_review_project_access(&account, 7, "42")
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }
    let mut update =
        json!({"role_id":ROLE,"schedule_id":id,"version":entry["version"],"enabled":false});
    let update_name = "update_assistant_schedule";
    for (field, value) in [
        ("review_profile", json!("general")),
        ("review_locale", json!("zh-CN")),
        ("review_automation_id", json!("different")),
    ] {
        let mut bad = update.clone();
        bad[field] = value;
        assert_eq!(
            handler
                .control_operation(&caller, update_name, bad)
                .await
                .unwrap_err()
                .code,
            "bad_request"
        );
    }
    update["review_project_id"] = json!("43");
    assert!(handler
        .control_operation(&caller, update_name, update.clone())
        .await
        .is_err());
    let mut forged = json!(handler.automation_store.get(id).unwrap());
    forged["taskRequest"]["standInCalendar"]["reviewProjectId"] = json!("43");
    forged["enabled"] = json!(false);
    assert_eq!(
        handler.update_automation(forged).await.unwrap_err().code,
        "permission_denied"
    );

    details.lock().unwrap()["access_role"] = json!("Viewer");
    assert_eq!(
        handler
            .control_operation(&caller, create_name, args)
            .await
            .unwrap()["already_exists"],
        true
    );
    update.as_object_mut().unwrap().remove("review_project_id");
    let paused = review(&handler, &caller, update_name, update, |preview| {
        assert_eq!(preview["reviewProjectId"], "42");
        assert_eq!(preview["reviewProfile"], "wework");
        assert_eq!(preview["reviewLocale"], "en");
        assert_eq!(preview["reviewAutomationId"], "team-recap_42");
        assert!(preview.get("reviewProjectName").is_none());
        "approve"
    })
    .await
    .unwrap();
    assert_eq!(paused["arrangement"]["enabled"], false);
    assert_eq!(paused["arrangement"]["review_project_id"], "42");
    server.abort();
}

async fn check_approved_run(handler: &RuntimeWorkRpcHandler, id: &str) {
    let (entry, run) = handler.automation_store.start_manual_run(id).unwrap();
    let actor = run.coordination.as_ref().unwrap().task_id.as_str();
    let (payload, _) = handler
        .prepare_stand_in_schedule(&entry, json!({"taskId":actor,"message":entry.prompt}))
        .await
        .unwrap();
    let origin = &payload["origin"];
    assert_eq!(origin["scheduledHistoryWindowHours"], 24);
    assert_eq!(origin["reviewProjectId"], "42");
    assert_eq!(origin["reviewProfile"], "wework");
    assert_eq!(origin["reviewLocale"], "en");
    assert_eq!(origin["reviewAutomationId"], "team-recap_42");
    let mut execution = payload["executionRequest"].clone();
    execution["user_id"] = json!(7);
    execution["origin"] = origin.clone();
    execution["runtimeLocalTaskId"] = json!(actor);
    execution["standInSchedule"] =
        json!({"userId":7,"roleId":ROLE,"id":id,"version":entry.version,"runId":run.id});
    let identity = crate::task_runtime::mcp::stand_in_identity(
        &serde_json::from_value(execution.clone()).unwrap(),
    )
    .unwrap();
    let mut active = seed(handler, actor);
    active.runtime_handle = json!({"origin":origin,"executionRequest":execution});
    handler.store.upsert_task(active);
    let list = || handler.stand_in_task_operation(identity.clone(), "list_tasks", json!({}));
    let sample = list().await.unwrap();
    assert_eq!(
        timestamp_ms_field(&sample, "windowEnd"),
        Some(run.scheduled_for.timestamp_millis())
    );
    for (field, value) in [
        ("reviewProjectId", json!("43")),
        ("reviewProfile", json!("general")),
        ("reviewLocale", json!("zh-CN")),
        ("reviewAutomationId", json!("other")),
    ] {
        handler.store.update_task(actor, |link| {
            link.runtime_handle["origin"] = origin.clone();
            link.runtime_handle["origin"][field] = value;
        });
        assert_eq!(list().await.unwrap_err().code, "permission_denied");
    }
}
