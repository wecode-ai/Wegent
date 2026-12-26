use super::super::tests::{context_for_device, seed};
use super::*;
use crate::workbench_control::{assert_output_contract, ControlTaskAuthority};

const DEVICE: &str = "assistant-profile-test-device";

fn fixture(root: &std::path::Path) -> (RuntimeWorkRpcHandler, ControlContext, LocalTaskStore) {
    let mut handler = RuntimeWorkRpcHandler::new(DEVICE, "unused");
    handler.store = RuntimeWorkStore::new(root.join("runtime.json"));
    handler.task_store_path = Arc::new(root.join("tasks.sqlite"));
    let connection = ConnectionConfig {
        backend_url: "https://backend.invalid".into(),
        auth_token: "wg-device-key".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    *handler.verified_connection_owner.lock().unwrap() =
        Some((connection_owner_key(&connection), Some(7)));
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
    (handler, caller, store)
}

#[tokio::test]
async fn creation_requires_native_confirmation_and_replays_preserve_the_review_slot() {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller, store) = fixture(root.path());
    let create =
        json!({"version":0,"request_key":"review","name":"Review","prompt":"Private recap"});
    let propose = |args| handler.control_operation(&caller, "propose_assistant", args);
    let draft = propose(create.clone()).await.unwrap();
    assert_output_contract("propose_assistant", &draft);
    assert_eq!(draft["status"], "pending_confirmation");
    assert_eq!(propose(create.clone()).await.unwrap(), draft);

    let mut different = create.clone();
    different["request_key"] = json!("another");
    assert_eq!(
        propose(different).await.unwrap_err().code,
        "proposal_pending"
    );
    let list = || {
        handler.control_operation(
            &caller,
            "list_assistants",
            json!({"role_id":draft["role_id"]}),
        )
    };
    let before = list().await.unwrap();
    assert_eq!(before["pending_proposal_id"], draft["proposal_id"]);
    assert_eq!(before["items"], json!([]));
    let pending = store.stand_in_proposal(7, None).unwrap();
    assert!(pending["continuation"].is_null());
    let role = &pending["settings"]["roles"][0];
    assert_eq!(role["connections"], json!([]));
    assert_eq!(role["collaboration"]["enabled"], false);
    assert!(role.get("taskPermissions").is_none());

    let mut prepared = pending["settings"].clone();
    prepared["roles"][0]["taskPermissions"] = json!({"permissionMode":"full-access"});
    let saved = store
        .resolve_stand_in_proposal(
            7,
            DEVICE,
            draft["proposal_id"].as_str().unwrap(),
            true,
            Some(prepared),
        )
        .unwrap();
    assert_eq!(
        saved["roles"][0]["taskPermissions"],
        json!({"permissionMode":"read-only"})
    );
    let after = list().await.unwrap();
    assert_output_contract("list_assistants", &after);
    assert!(after["pending_proposal_id"].is_null());
    assert_eq!(
        after["items"],
        json!([{"role_id":draft["role_id"],"name":"Review","enabled":true,
            "prompt":"Private recap","task_permission_mode":"read-only"}])
    );
    assert_eq!(
        propose(create.clone()).await.unwrap()["status"],
        "unchanged"
    );
    let mut conflict = create;
    conflict["prompt"] = json!("Changed intent");
    assert_eq!(
        propose(conflict).await.unwrap_err().code,
        "request_key_conflict"
    );
    assert!(store.stand_in_proposal(7, None).unwrap().is_null());
}

fn role(id: &str, device: &str) -> Value {
    json!({"id":id,"name":id,"enabled":true,
        "executionDeviceId":device,"prompt":"Private notes",
        "collaboration":{"enabled":false,"allProjects":false,"projects":[],"excludedProjects":[],"tags":[]}})
}

#[tokio::test]
async fn discovery_and_edits_isolate_the_selected_local_identity_and_its_private_chat() {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller, store) = fixture(root.path());
    let mut settings = store.configured_personal_stand_in(7, DEVICE).unwrap();
    settings["roles"] = json!([role("local", DEVICE), role("remote", "elsewhere")]);
    settings["roles"][0]["taskPermissions"] = json!({"permissionMode":"full-access"});
    settings["roles"][0]["connections"] = json!([{
        "id":"resource","name":"Confidential source","providerId":"test-provider",
        "kind":"group","profile":"private-account","policy":{"automatic":false,"askBeforeAct":true}
    }]);
    let saved = store.save_personal_stand_in(7, DEVICE, settings).unwrap();
    let list = |args| handler.control_operation(&caller, "list_assistants", args);
    let summary = list(json!({})).await.unwrap();
    assert_output_contract("list_assistants", &summary);
    assert_eq!(
        summary["items"],
        json!([{"role_id":"local","name":"local","enabled":true}])
    );
    let task = conversation_task_id(7, Some("local"));
    seed(&handler, &task);
    handler.store.update_task(&task, |link| {
        link.runtime_handle["executionRequest"]["user_id"] = json!(8);
        link.runtime_handle["origin"] = json!({"type":"stand_in_identity","initiatedBy":"stand_in_identity",
            "userId":7,"standInId":"local","deviceId":DEVICE});
    });
    let detail = || list(json!({"role_id":"local"}));
    assert!(detail().await.unwrap()["items"][0]
        .get("conversation_id")
        .is_none());
    handler.store.update_task(&task, |link| {
        link.runtime_handle["executionRequest"]["user_id"] = json!(7);
    });
    let selected = detail().await.unwrap();
    assert_eq!(
        selected["items"][0]["conversation_id"],
        workbench_control::conversation_id(DEVICE, &task)
    );
    assert!(!selected.to_string().contains("private-account"));
    store.set_assistant_stopped(7, "local", true).unwrap();
    let stopped = detail().await.unwrap();
    assert_eq!(stopped["items"][0]["enabled"], false);
    assert!(stopped["items"][0].get("conversation_id").is_none());
    store.set_assistant_stopped(7, "local", false).unwrap();

    let propose = |id: &str, version: &Value| {
        handler.control_operation(
            &caller,
            "propose_assistant",
            json!({
                "role_id":id, "version":version, "prompt":"Updated instructions"
            }),
        )
    };
    assert_eq!(
        propose("remote", &saved["version"]).await.unwrap_err().code,
        "not_found"
    );
    assert_eq!(
        propose("local", &json!(0)).await.unwrap_err().code,
        "version_conflict"
    );
    let draft = propose("local", &saved["version"]).await.unwrap();
    let proposal = store.stand_in_proposal(7, None).unwrap();
    assert_eq!(proposal["id"], draft["proposal_id"]);
    let mut expected = saved;
    expected["roles"][0]["prompt"] = json!("Updated instructions");
    assert_eq!(proposal["settings"], expected);
}

#[tokio::test]
async fn direct_code_workspace_turn_reads_profiles_without_inheriting_configuration() {
    let root = tempfile::tempdir().unwrap();
    let (handler, mut caller, store) = fixture(root.path());
    let mut connection = handler.backend_connection_snapshot().unwrap().unwrap();
    connection.auth_token = "desktop-session".into();
    *handler.verified_connection_owner.lock().unwrap() =
        Some((connection_owner_key(&connection), Some(7)));
    *handler.backend_connection.lock().unwrap() = Some(connection);
    let mut settings = store.configured_personal_stand_in(7, DEVICE).unwrap();
    settings["roles"] = json!([role("local", DEVICE)]);
    store.save_personal_stand_in(7, DEVICE, settings).unwrap();
    caller.task_authority = None;
    caller.request.runtime_project_key = Some("code".into());
    let mut task = seed(&handler, "caller");
    task.runtime_project_key = caller.request.runtime_project_key.clone();
    task.runtime_handle["executionRequest"]["user_id"] = json!(7);
    handler.store.upsert_task(task.clone());

    let read = async |context: &ControlContext, args| {
        handler
            .control_operation(context, "list_assistants", args)
            .await
    };
    assert_eq!(
        read(&caller, json!({})).await.unwrap_err().code,
        "permission_denied"
    );
    use crate::runtime_work::handler::runtime_rpc::bind_continuation;
    let edit = json!({"retrySourceTurnId": "previous"});
    for (desktop, project) in [(false, None), (true, Some("different"))] {
        let mut other = caller.clone();
        other.request.runtime_project_key = project.map(str::to_owned);
        bind_continuation(&mut other.request, &edit, &task, desktop);
        assert_eq!(
            read(&other, json!({})).await.unwrap_err().code,
            "permission_denied"
        );
    }
    caller.request.runtime_project_key = None;
    bind_continuation(&mut caller.request, &edit, &task, true);
    assert_eq!(caller.request.runtime_project_key, task.runtime_project_key);
    let profile = read(&caller, json!({})).await.unwrap();
    assert_eq!(
        profile["items"],
        json!([{"role_id":"local","name":"local","enabled":true}])
    );
    let detail = read(&caller, json!({"role_id":"local"})).await.unwrap();
    assert_eq!(detail["items"][0]["prompt"], "Private notes");
    for (name, args) in [
        (
            "propose_assistant",
            json!({"version":profile["version"],"role_id":"local","name":"Edited"}),
        ),
        ("list_assistant_schedules", json!({"role_id":"local"})),
    ] {
        assert_eq!(
            handler
                .control_operation(&caller, name, args)
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }
    assert!(store.stand_in_proposal(7, None).unwrap().is_null());
    for (field, value) in [
        ("resource_event_keys", json!(["event"])),
        ("source", json!({"source":"wework_control"})),
        ("origin", json!({"type":"issue_dispatch"})),
        ("user_id", json!(8)),
    ] {
        let mut other = caller.clone();
        other.request.extra.insert(field.into(), value);
        assert_eq!(
            read(&other, json!({})).await.unwrap_err().code,
            "permission_denied"
        );
    }
    task.runtime_handle["executionRequest"]["user_id"] = json!(8);
    handler.store.upsert_task(task);
    assert_eq!(
        read(&caller, json!({})).await.unwrap_err().code,
        "permission_denied"
    );
    // Matching task and turn IDs still cannot authorize a different logged-in user.
    caller.request.extra.insert("user_id".into(), json!(8));
    caller.request.direct_owner_id = Some(8);
    assert_eq!(
        read(&caller, json!({})).await.unwrap_err().code,
        "permission_denied"
    );
}

#[tokio::test]
async fn profile_payloads_cannot_supply_grants_or_borrow_another_owner() {
    let root = tempfile::tempdir().unwrap();
    let (handler, caller, store) = fixture(root.path());
    let mut args =
        json!({"version":0,"request_key":"review","name":"Review","prompt":"Private recap"});
    for field in [
        "taskPermissions",
        "connections",
        "user_id",
        "executionDeviceId",
        "accept",
    ] {
        args[field] = json!(true);
        assert_eq!(
            handler
                .control_operation(&caller, "propose_assistant", args.clone())
                .await
                .unwrap_err()
                .code,
            "bad_request"
        );
        args.as_object_mut().unwrap().remove(field);
    }
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .authenticated_user_id = Some(8);
    assert_eq!(
        handler
            .control_operation(&caller, "propose_assistant", args)
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert!(store.stand_in_proposal(7, None).unwrap().is_null());
    assert!(store.stand_in_proposal(8, None).unwrap().is_null());
}
