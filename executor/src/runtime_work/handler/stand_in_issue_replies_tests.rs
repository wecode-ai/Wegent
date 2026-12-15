use super::*;

#[tokio::test]
async fn issue_conversations_do_not_depend_on_intake_or_current_assignment() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, origin, mut settings) = paused_issue_fixture(root.path());
    let mut request = ExecutionRequest::default();
    request.extra.insert("origin".into(), origin.clone());
    handler
        .validate_stand_in_issue_request(&request)
        .await
        .unwrap();
    let roles = crate::task_runtime::personal_stand_in::stand_in_identities(&settings);
    assert!(issue_reply_role(&roles, &origin).is_some());
    for field in ["trigger", "humanAssignmentId", "triggerCommentId"] {
        let mut forged = origin.clone();
        forged[field] = json!("forged");
        request.extra.insert("origin".into(), forged);
        assert_eq!(
            handler
                .validate_stand_in_issue_request(&request)
                .await
                .unwrap_err(),
            "Issue conversation owner does not match"
        );
    }
    let mut automatic = origin.clone();
    automatic["trigger"] = json!("assignment");
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle["origin"] = automatic.clone()
    });
    request.extra.insert("origin".into(), automatic.clone());
    assert!(issue_reply_role(&roles, &automatic).is_some());
    handler
        .validate_stand_in_issue_request(&request)
        .await
        .unwrap();
    assert!(issue_reply_role(&[], &origin).is_none());
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle["origin"] = origin.clone()
    });
    request.extra.insert("origin".into(), origin);
    settings["roles"][0]["collaboration"]["enabled"] = json!(false);
    store
        .save_personal_stand_in(7, "mac", settings.clone())
        .unwrap();
    handler
        .validate_stand_in_issue_request(&request)
        .await
        .unwrap();
    let link = handler.local_task_link("issue-chat").unwrap();
    assert_eq!(
        handler
            .validate_followup_role(&store, 7, &settings["roles"][0], &link)
            .await
            .unwrap_err()
            .message,
        "Work project is no longer connected"
    );
    let project = link.runtime_handle["origin"]["cloudProjectId"]
        .as_str()
        .unwrap();
    let issue_id = link.runtime_handle["origin"]["loopItemId"]
        .as_str()
        .unwrap();
    let issue = store.get_task(project, issue_id).unwrap();
    store
        .update_task(
            project,
            issue_id,
            serde_json::from_value(json!({"version":issue.version,"assignee_user_id":8})).unwrap(),
        )
        .unwrap();
    handler
        .validate_stand_in_issue_request(&request)
        .await
        .unwrap();
    let issue = store.get_task(project, issue_id).unwrap();
    store
        .update_task(
            project,
            issue_id,
            serde_json::from_value(json!({"version":issue.version,"assignee_user_id":null}))
                .unwrap(),
        )
        .unwrap();
    handler
        .validate_stand_in_issue_request(&request)
        .await
        .unwrap();
}

fn issue_handler(root: &Path, device: &str) -> RuntimeWorkRpcHandler {
    // Construction runs recovery before the fixture can replace the store.
    let _guard = crate::test_env::lock();
    let _home = super::super::tests::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.to_str().unwrap());
    RuntimeWorkRpcHandler::new(device, "unused")
}

fn paused_issue_fixture(root: &Path) -> (RuntimeWorkRpcHandler, LocalTaskStore, Value, Value) {
    let mut handler = issue_handler(root, "mac");
    handler.store = RuntimeWorkStore::new(root.join("runtime.json"));
    handler.task_store_path = Arc::new(root.join("tasks.sqlite"));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let project = store
        .create_project(serde_json::from_value(json!({"name":"Manual Issue"})).unwrap())
        .unwrap();
    let issue = store
        .create_task(
            &project.id,
            serde_json::from_value(json!({"title":"Review","assignee_user_id":7})).unwrap(),
        )
        .unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["roles"] = json!([crate::test_env::stand_in_role("mac")]);
    settings["roles"][0]["enabled"] = json!(false);
    settings["roles"][0]["collaboration"] = json!({"enabled":true,"allProjects":false,"projects":[{"id":project.id,"store":"local"}],"excludedProjects":[],"tags":[],"policy":{"automatic":false,"askBeforeAct":false}});
    let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let origin = json!({"type":"issue_dispatch","initiatedBy":"stand_in","trigger":"manual","publicConversation":true,"runtimeTaskId":"issue-chat","userId":7,"standInId":"default","projectStore":"local","cloudProjectId":project.id,"loopItemId":issue.id,"humanAssignmentId":format!("{}-{}",issue.id,issue.metadata["assignment_history"].as_array().unwrap().len())});
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "issue-chat".into(),
        runtime_handle: json!({"origin":origin}),
        ..Default::default()
    });
    (handler, store, origin, settings)
}

#[tokio::test]
async fn prepared_issue_activation_reconciles_two_waiting_requests_after_worker_starts() {
    verify_waiting_activation(false, IssueActivation::Prepared).await;
}

#[tokio::test]
async fn stopping_a_completed_activation_removes_it_from_prepared_results() {
    verify_waiting_activation(false, IssueActivation::Stopped).await;
}

#[tokio::test]
async fn reassignment_while_activation_waits_preserves_completed_attempt() {
    verify_waiting_activation(true, IssueActivation::Prepared).await;
}

#[tokio::test]
async fn result_continues_a_pre_upgrade_assignment_once_without_preparation() {
    verify_waiting_activation(false, IssueActivation::Legacy).await;
}

#[tokio::test]
async fn reassignment_blocks_a_dynamic_result_waiting_for_admission() {
    verify_waiting_activation(true, IssueActivation::Legacy).await;
}

#[tokio::test]
async fn trusted_dispatch_reconnects_an_earlier_unbound_issue_task() {
    verify_waiting_activation(false, IssueActivation::Unbound).await;
    verify_waiting_activation(true, IssueActivation::Unbound).await;
}

#[tokio::test]
async fn restarting_the_trigger_invalidates_only_its_old_result_not_the_target_request_id() {
    verify_waiting_activation(false, IssueActivation::Revised).await;
}

#[tokio::test]
async fn reassigning_back_to_original_owner_rejects_old_triggers_for_prepared_coordination() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut origin, mut settings) = paused_issue_fixture(root.path());
    settings["roles"][0]["enabled"] = json!(true);
    settings["roles"][0]["collaboration"]["policy"]["automatic"] = json!(true);
    let mut specialist = crate::test_env::stand_in_role("mac");
    specialist["id"] = json!("tester");
    specialist["name"] = json!("Tester");
    specialist["enabled"] = json!(true);
    settings["roles"].as_array_mut().unwrap().push(specialist);
    let mut builder = crate::test_env::stand_in_role("remote");
    builder["id"] = json!("builder");
    builder["name"] = json!("Builder");
    builder["enabled"] = json!(true);
    settings["roles"].as_array_mut().unwrap().push(builder);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    origin["deviceId"] = json!("mac");
    origin["trigger"] = json!("assignment");
    let issue_identity = super::stand_in_task_permissions::issue_conversation_identity(&origin);
    handler
        .store
        .bind_issue_conversation(&issue_identity, "issue-chat")
        .unwrap();
    let connection = ConnectionConfig {
        backend_url: "https://example.invalid".into(),
        auth_token: "fixture".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    *handler.verified_connection_owner.lock().unwrap() = Some((
        super::runtime_owner::connection_owner_key(&connection),
        Some(7),
    ));
    *handler.backend_connection.lock().unwrap() = Some(connection);

    let first_scope = super::stand_in_role_delegation::issue_coordination_scope(&origin).unwrap();
    let make_intent = |role: &str, batch: &str, device: &str, route: Value| {
        json!({"roleId":role,"requestId":batch,"sourceTaskId":"issue-chat","sourceDevice":"mac",
            "sourceRoute":route,"targetDevice":device,"title":role,"message":"Work",
            "roleDelegation":{"root":batch,"ancestors":["issue-chat"],"roles":["default",role],"rootDevice":"mac"},
            "issueDelegationGrant":{"userId":7,"rootTaskId":"issue-chat","root":batch}})
    };

    // Under assignment #1, create three triggers: bound to assignment #1, unbound mention, and legacy.
    let mut old_bound = make_intent("builder", "old-bound-root", "remote", json!("mac"));
    old_bound["issueDelegationGrant"]["coordination"] =
        json!({"scope":first_scope,"taskId":"old-bound","operations":["status","continue"]});
    let mut old_unbound = make_intent("builder", "old-unbound-root", "remote", json!("mac"));
    old_unbound["issueDelegationGrant"]["coordination"] = Value::Null;
    let old_legacy = make_intent("builder", "old-legacy-root", "remote", json!("mac"));
    for (id, batch, intent) in [
        ("old-bound", "old-bound-root", &old_bound),
        ("old-unbound", "old-unbound-root", &old_unbound),
        ("old-legacy", "old-legacy-root", &old_legacy),
    ] {
        store
            .reserve_stand_in_role_request(id, 7, batch, intent, 16)
            .unwrap();
        store
            .record_stand_in_role_task_address(id, 7, 0, "remote")
            .unwrap();
        assert!(store
            .stage_remote_stand_in_role_result(
                id,
                7,
                0,
                &json!({"taskId":id,"attempt":0,"status":"done","resultId":format!("{id}-result"),"conclusion":"Old build"})
            )
            .unwrap());
    }
    // Pin old legacy created_at clearly before the upcoming reassignment timestamp.
    rusqlite::Connection::open(root.path().join("tasks.sqlite"))
        .unwrap()
        .execute(
            "UPDATE loop_items SET created_at='2026-01-01T00:00:00Z' WHERE id IN ('old-bound','old-unbound','old-legacy')",
            [],
        )
        .unwrap();

    // Reassign away to user 8, then back to user 7 (new formal assignment identity).
    let project = origin["cloudProjectId"].as_str().unwrap().to_owned();
    let issue_id = origin["loopItemId"].as_str().unwrap().to_owned();
    for assignee in [8_i64, 7_i64] {
        let version = store.get_task(&project, &issue_id).unwrap().version;
        store
            .update_task(
                &project,
                &issue_id,
                serde_json::from_value(json!({"version":version,"assignee_user_id":assignee}))
                    .unwrap(),
            )
            .unwrap();
    }
    let current_history = store.get_task(&project, &issue_id).unwrap().metadata
        ["assignment_history"]
        .as_array()
        .unwrap()
        .len();
    origin["humanAssignmentId"] = json!(format!("{issue_id}-{current_history}"));
    let second_scope = super::stand_in_role_delegation::issue_coordination_scope(&origin).unwrap();
    assert_ne!(
        first_scope["humanAssignmentId"],
        second_scope["humanAssignmentId"]
    );

    // Under assignment #2, create a completed target task bound to the new assignment scope.
    let mut new_target = make_intent("tester", "new-test-root", "mac", Value::Null);
    new_target["issueDelegationGrant"]["coordination"] =
        json!({"scope":second_scope,"taskId":"new-test","operations":["status","continue"]});
    store
        .reserve_stand_in_role_request("new-test", 7, "new-test-root", &new_target, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("new-test", 7, 0, "mac")
        .unwrap();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "new-test".into(),
        thread_id: Some("new-test-thread".into()),
        status: "done".into(),
        completed_at: Some(1),
        runtime_handle: json!({"origin":{"type":"stand_in_task","userId":7,"deviceId":"mac",
            "standInId":"tester","sourceTaskId":"issue-chat","roleDelegation":new_target["roleDelegation"]},
            "executionRequest":{"user_id":7,"standInDelegation":{"attempt":0,"userId":7,
                "sourceTaskId":"issue-chat","roleDelegation":new_target["roleDelegation"]}}}),
        ..Default::default()
    });

    // Stamp a trusted owner turn on assignment #2 and try preparing after each old trigger.
    let mut owner_req: ExecutionRequest = serde_json::from_value(json!({
        "task_id":"issue-chat","origin":origin,"user_id":7,
        "runtime_command_id":"assignment-2-dispatch"
    }))
    .unwrap();
    let owner_identity = crate::task_runtime::mcp::stand_in_identity(&owner_req).unwrap();
    handler
        .stamp_stand_in_owner_request("issue-chat", &mut owner_req, false, true)
        .unwrap();
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle = json!({"origin":origin});
        super::store_runtime_execution_request(&mut link.runtime_handle, &owner_req);
    });
    for (trigger_id, request_id) in [
        ("old-bound", "prep-old-bound"),
        ("old-unbound", "prep-old-unbound"),
        ("old-legacy", "prep-old-legacy"),
    ] {
        let error = handler
            .role_delegation_operation(
                &owner_identity,
                "delegate_role_task",
                &json!({
                    "taskId":"new-test",
                    "roleId":"tester",
                    "requestId":request_id,
                    "prepareAfterTaskId":trigger_id,
                    "message":"Should not prepare after prior assignment trigger"
                }),
                Some("assignment-2-dispatch"),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "permission_denied", "trigger={trigger_id}");
    }
    assert!(store.stand_in_role_request("new-test", 7).unwrap().unwrap()
        ["pendingPreparedCoordination"]
        .is_null());

    // Even if a result callback for an old trigger runs under assignment #2, listing and
    // activating prepared plans must reject it.
    for (trigger_id, trigger_root) in [
        ("old-bound", "old-bound-root"),
        ("old-unbound", "old-unbound-root"),
        ("old-legacy", "old-legacy-root"),
    ] {
        let receipt = format!("{trigger_id}-result");
        let plan = json!({
            "scope":second_scope,
            "triggerTaskId":trigger_id,
            "triggerRoot":trigger_root,
            "triggerAttempt":0,
        });
        let mut forged = new_target.clone();
        forged["followupRequestId"] = json!(format!("forged-{trigger_id}"));
        forged["preparedCoordination"] = plan.clone();
        let mut target_row = store.stand_in_role_request("new-test", 7).unwrap().unwrap();
        target_row["pendingPreparedCoordination"] =
            json!({"baseAttempt":0,"requestRoot":trigger_root,"intent":forged});
        let mut trigger_row = store.stand_in_role_request(trigger_id, 7).unwrap().unwrap();
        trigger_row["preparedTargets"] =
            json!([{"taskId":"new-test","attempt":1,"triggerAttempt":0}]);
        let conn = rusqlite::Connection::open(root.path().join("tasks.sqlite")).unwrap();
        conn.execute(
            "UPDATE loop_items SET metadata=?1 WHERE id='new-test'",
            [target_row.to_string()],
        )
        .unwrap();
        conn.execute(
            "UPDATE loop_items SET metadata=?1 WHERE id=?2",
            rusqlite::params![trigger_row.to_string(), trigger_id],
        )
        .unwrap();
        drop(conn);

        let mut callback_req: ExecutionRequest = serde_json::from_value(json!({
            "task_id":"issue-chat","origin":origin,"user_id":7,
            "runtime_command_id":receipt,"standInRoleResultTaskId":trigger_id,
            "standInRoleResultAttempt":0,"standInRoleResultRoot":trigger_root
        }))
        .unwrap();
        let callback_identity = crate::task_runtime::mcp::stand_in_identity(&callback_req).unwrap();
        handler
            .stamp_stand_in_owner_request("issue-chat", &mut callback_req, true, false)
            .unwrap();
        handler.store.update_task("issue-chat", |link| {
            super::store_runtime_execution_request(&mut link.runtime_handle, &callback_req);
        });

        let list_err = handler
            .role_delegation_operation(
                &callback_identity,
                "list_role_tasks",
                &json!({"scope":"prepared"}),
                Some(&receipt),
            )
            .await
            .unwrap_err();
        assert_eq!(
            list_err.code, "permission_denied",
            "list trigger={trigger_id}"
        );

        let activate_err = handler
            .role_delegation_operation(
                &callback_identity,
                "activate_prepared_role_task",
                &json!({"taskId":"new-test","attempt":1}),
                Some(&receipt),
            )
            .await
            .unwrap_err();
        assert_eq!(
            activate_err.code, "permission_denied",
            "activate trigger={trigger_id}"
        );
        let unchanged = store.stand_in_role_request("new-test", 7).unwrap().unwrap();
        assert_eq!(unchanged["attempt"].as_u64().unwrap_or(0), 0);
        assert!(unchanged["preparedCoordination"].is_null());
    }

    // Symmetric check: old unbound/legacy/bound targets from assignment #1 must also be
    // rejected as prepared targets under a new assignment #2 trigger, and ordinary owner
    // continuation must not bind an old unbound target into assignment #2.
    let mut new_trigger = make_intent("builder", "new-build-root", "remote", json!("mac"));
    new_trigger["issueDelegationGrant"]["coordination"] =
        json!({"scope":second_scope,"taskId":"new-build","operations":["status","continue"]});
    store
        .reserve_stand_in_role_request("new-build", 7, "new-build-root", &new_trigger, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("new-build", 7, 0, "remote")
        .unwrap();
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle = json!({"origin":origin});
        super::store_runtime_execution_request(&mut link.runtime_handle, &owner_req);
    });
    for (target_id, request_id) in [
        ("old-bound", "prep-target-old-bound"),
        ("old-unbound", "prep-target-old-unbound"),
        ("old-legacy", "prep-target-old-legacy"),
    ] {
        let error = handler
            .role_delegation_operation(
                &owner_identity,
                "delegate_role_task",
                &json!({
                    "taskId":target_id,
                    "roleId":"builder",
                    "requestId":request_id,
                    "prepareAfterTaskId":"new-build",
                    "message":"Should not prepare old assignment target"
                }),
                Some("assignment-2-dispatch"),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "permission_denied", "target={target_id}");
    }
    // Even if a stale prepared plan exists on old-unbound/old-legacy pointing to new-build,
    // listing hides it and activation rejects it.
    assert!(store
        .stage_remote_stand_in_role_result(
            "new-build",
            7,
            0,
            &json!({"taskId":"new-build","attempt":0,"status":"done","resultId":"new-build-result","conclusion":"New build"})
        )
        .unwrap());
    for target_id in ["old-unbound", "old-legacy"] {
        let plan = json!({
            "scope":second_scope,
            "triggerTaskId":"new-build",
            "triggerRoot":"new-build-root",
            "triggerAttempt":0,
        });
        let mut target_row = store.stand_in_role_request(target_id, 7).unwrap().unwrap();
        let mut forged = target_row["intent"].clone();
        forged["followupRequestId"] = json!(format!("forged-target-{target_id}"));
        forged["preparedCoordination"] = plan;
        forged["issueDelegationGrant"]["coordination"] =
            json!({"scope":second_scope,"taskId":target_id,"operations":["status","continue"]});
        target_row["pendingPreparedCoordination"] =
            json!({"baseAttempt":0,"requestRoot":"new-build-root","intent":forged});
        let mut trigger_row = store
            .stand_in_role_request("new-build", 7)
            .unwrap()
            .unwrap();
        trigger_row["preparedTargets"] =
            json!([{"taskId":target_id,"attempt":1,"triggerAttempt":0}]);
        let conn = rusqlite::Connection::open(root.path().join("tasks.sqlite")).unwrap();
        conn.execute(
            "UPDATE loop_items SET metadata=?1 WHERE id=?2",
            rusqlite::params![target_row.to_string(), target_id],
        )
        .unwrap();
        conn.execute(
            "UPDATE loop_items SET metadata=?1 WHERE id='new-build'",
            [trigger_row.to_string()],
        )
        .unwrap();
        drop(conn);

        let mut callback_req: ExecutionRequest = serde_json::from_value(json!({
            "task_id":"issue-chat","origin":origin,"user_id":7,
            "runtime_command_id":"new-build-result","standInRoleResultTaskId":"new-build",
            "standInRoleResultAttempt":0,"standInRoleResultRoot":"new-build-root"
        }))
        .unwrap();
        let callback_identity = crate::task_runtime::mcp::stand_in_identity(&callback_req).unwrap();
        handler
            .stamp_stand_in_owner_request("issue-chat", &mut callback_req, true, false)
            .unwrap();
        handler.store.update_task("issue-chat", |link| {
            super::store_runtime_execution_request(&mut link.runtime_handle, &callback_req);
        });
        let listed = handler
            .role_delegation_operation(
                &callback_identity,
                "list_role_tasks",
                &json!({"scope":"prepared"}),
                Some("new-build-result"),
            )
            .await
            .unwrap();
        assert_eq!(listed["tasks"], json!([]), "listed target={target_id}");
        let activate_err = handler
            .role_delegation_operation(
                &callback_identity,
                "activate_prepared_role_task",
                &json!({"taskId":target_id,"attempt":1}),
                Some("new-build-result"),
            )
            .await
            .unwrap_err();
        assert_eq!(
            activate_err.code, "permission_denied",
            "activate target={target_id}"
        );
    }

    // Direct trusted continuation on an old unbound remote target keeps its ordinary
    // continuation path without stamping assignment #2's coordination scope.
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle = json!({"origin":origin});
        super::store_runtime_execution_request(&mut link.runtime_handle, &owner_req);
    });
    let mut clean_unbound = store
        .stand_in_role_request("old-unbound", 7)
        .unwrap()
        .unwrap();
    clean_unbound
        .as_object_mut()
        .unwrap()
        .remove("pendingPreparedCoordination");
    clean_unbound["resultStatus"] = json!("done");
    clean_unbound["resultReceipt"] = json!("old-unbound-result");
    rusqlite::Connection::open(root.path().join("tasks.sqlite"))
        .unwrap()
        .execute(
            "UPDATE loop_items SET metadata=?1 WHERE id='old-unbound'",
            [clean_unbound.to_string()],
        )
        .unwrap();
    let direct = handler
        .role_delegation_operation(
            &owner_identity,
            "delegate_role_task",
            &json!({
                "taskId":"old-unbound",
                "roleId":"builder",
                "requestId":"direct-old-unbound",
                "message":"Continue historical task without enrolling into new assignment"
            }),
            Some("assignment-2-dispatch"),
        )
        .await
        .unwrap();
    assert_eq!(direct["accepted"], true);
    let after_direct = store
        .stand_in_role_request("old-unbound", 7)
        .unwrap()
        .unwrap();
    assert_eq!(after_direct["attempt"], 1);
    assert!(
        after_direct["intent"]["issueDelegationGrant"]["coordination"].is_null(),
        "old unbound target must not be bound into assignment #2: {after_direct}"
    );
}

#[tokio::test]
async fn mention_parent_reassignment_rejects_local_prepared_coordination_before_dispatch() {
    use axum::{routing::get, Json, Router};
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut origin, mut settings) = paused_issue_fixture(root.path());
    settings["roles"][0]["enabled"] = json!(true);
    settings["roles"][0]["collaboration"]["policy"]["automatic"] = json!(true);
    let mut specialist = crate::test_env::stand_in_role("mac");
    specialist["id"] = json!("tester");
    specialist["name"] = json!("Tester");
    specialist["enabled"] = json!(true);
    settings["roles"].as_array_mut().unwrap().push(specialist);
    let mut builder = crate::test_env::stand_in_role("remote");
    builder["id"] = json!("builder");
    builder["name"] = json!("Builder");
    builder["enabled"] = json!(true);
    settings["roles"].as_array_mut().unwrap().push(builder);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    origin["deviceId"] = json!("mac");
    origin["trigger"] = json!("mention");
    origin["triggerCommentId"] = json!("comment-1");
    origin["coordinationAssignmentId"] = origin["humanAssignmentId"].clone();
    let project = origin["cloudProjectId"].as_str().unwrap().to_owned();
    let issue_id = origin["loopItemId"].as_str().unwrap().to_owned();
    let issue_identity = super::stand_in_task_permissions::issue_conversation_identity(&origin);
    handler
        .store
        .bind_issue_conversation(&issue_identity, "issue-chat")
        .unwrap();
    let router = Router::new().route(
        &format!("/api/v1/cloud-projects/{project}/loop-items/{issue_id}/activity-comments"),
        get(|| async {
            Json(json!([{
                "id":"comment-1",
                "body":"@default please check",
                "mentions":[{"type":"user","id":"7"}]
            }]))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let connection = ConnectionConfig {
        backend_url: format!("http://{}", listener.local_addr().unwrap()),
        auth_token: "fixture".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    *handler.verified_connection_owner.lock().unwrap() = Some((
        super::runtime_owner::connection_owner_key(&connection),
        Some(7),
    ));
    *handler.backend_connection.lock().unwrap() = Some(connection);
    let scope = super::stand_in_role_delegation::issue_coordination_scope(&origin).unwrap();
    let mut target = json!({
        "roleId":"tester","requestId":"test-0","sourceTaskId":"issue-chat","sourceDevice":"mac",
        "sourceRoute":Value::Null,"targetDevice":"mac","title":"Tester","message":"Initial work",
        "roleDelegation":{"root":"test-root","ancestors":["issue-chat"],"roles":["default","tester"],"rootDevice":"mac"},
        "issueDelegationGrant":{"userId":7,"rootTaskId":"issue-chat","root":"test-root",
            "coordination":{"scope":scope,"taskId":"test","operations":["status","continue"]}}
    });
    let trigger = json!({
        "roleId":"builder","requestId":"build-0","sourceTaskId":"issue-chat","sourceDevice":"mac",
        "sourceRoute":json!("mac"),"targetDevice":"remote","title":"Builder","message":"Build",
        "roleDelegation":{"root":"build-root","ancestors":["issue-chat"],"roles":["default","builder"],"rootDevice":"mac"},
        "issueDelegationGrant":{"userId":7,"rootTaskId":"issue-chat","root":"build-root",
            "coordination":{"scope":scope,"taskId":"build","operations":["status","continue"]}}
    });
    store
        .reserve_stand_in_role_request("test", 7, "test-root", &target, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("test", 7, 0, "mac")
        .unwrap();
    store
        .reserve_stand_in_role_request("build", 7, "build-root", &trigger, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("build", 7, 0, "remote")
        .unwrap();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "test".into(),
        thread_id: Some("test-thread".into()),
        status: "done".into(),
        completed_at: Some(1),
        runtime_handle: json!({"origin":{"type":"stand_in_task","userId":7,"deviceId":"mac",
            "standInId":"tester","sourceTaskId":"issue-chat","roleDelegation":target["roleDelegation"]},
            "executionRequest":{"user_id":7,"standInDelegation":{"attempt":0,"userId":7,
                "sourceTaskId":"issue-chat","roleDelegation":target["roleDelegation"]}}}),
        ..Default::default()
    });
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle["origin"] = origin.clone();
        link.runtime_handle["executionRequest"] = json!({"user_id": 7});
    });
    target["followupRequestId"] = json!("retest-after-build");
    target["message"] = json!("Run retest");
    target["preparedCoordination"] = json!({"scope":scope,"triggerTaskId":"build","triggerRoot":"build-root","triggerAttempt":0});
    store
        .continue_stand_in_role_request("test", 7, "build-root", &target, Some(0))
        .unwrap();
    assert!(store
        .stage_remote_stand_in_role_result(
            "build",
            7,
            0,
            &json!({"taskId":"build","attempt":0,"status":"done","resultId":"build-result","conclusion":"Built"})
        )
        .unwrap());
    let activation = json!({
        "scope":scope,"triggerTaskId":"build","triggerRoot":"build-root","triggerAttempt":0,
        "receipt":"build-result",
        "evidence":{"taskId":"build","attempt":0,"status":"done","conclusion":"Built"}
    });
    let (activated, _) = store
        .activate_prepared_role_task("test", 7, 1, &activation)
        .unwrap();
    assert_eq!(activated["attempt"], 1);

    // Reassign the Issue away while the activated local continuation is queued for dispatch.
    let version = store.get_task(&project, &issue_id).unwrap().version;
    store
        .update_task(
            &project,
            &issue_id,
            serde_json::from_value(json!({"version":version,"assignee_user_id":8})).unwrap(),
        )
        .unwrap();

    handler.flush_stand_in_role_dependencies().await.unwrap();
    server.abort();
    let after = handler.local_task_link("test").unwrap();
    assert_eq!(after.status, "done");
    assert_eq!(
        after.runtime_handle["executionRequest"]["standInDelegation"]["attempt"],
        0
    );
    let request_after = store.stand_in_role_request("test", 7).unwrap().unwrap();
    assert_eq!(
        request_after["terminalError"], "permission_denied",
        "{request_after}"
    );
}

#[derive(Clone, Copy, PartialEq)]
enum IssueActivation {
    Prepared,
    Stopped,
    Legacy,
    Unbound,
    Revised,
}

async fn verify_waiting_activation(reassign: bool, activation: IssueActivation) {
    let dynamic = !matches!(
        activation,
        IssueActivation::Prepared | IssueActivation::Stopped
    );
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut origin, mut settings) = paused_issue_fixture(root.path());
    settings["roles"][0]["enabled"] = json!(true);
    settings["roles"][0]["collaboration"]["policy"]["automatic"] = json!(true);
    let mut specialist = crate::test_env::stand_in_role("mac");
    specialist["id"] = json!("tester");
    specialist["name"] = json!("Tester");
    specialist["enabled"] = json!(true);
    settings["roles"].as_array_mut().unwrap().push(specialist);
    let mut builder = crate::test_env::stand_in_role("remote");
    builder["id"] = json!("builder");
    builder["name"] = json!("Builder");
    builder["enabled"] = json!(true);
    settings["roles"].as_array_mut().unwrap().push(builder);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    origin["deviceId"] = json!("mac");
    origin["trigger"] = json!("assignment");
    let issue = super::stand_in_task_permissions::issue_conversation_identity(&origin);
    handler
        .store
        .bind_issue_conversation(&issue, "issue-chat")
        .unwrap();
    let connection = ConnectionConfig {
        backend_url: "https://example.invalid".into(),
        auth_token: "fixture".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    *handler.verified_connection_owner.lock().unwrap() = Some((
        super::runtime_owner::connection_owner_key(&connection),
        Some(7),
    ));
    *handler.backend_connection.lock().unwrap() = Some(connection);

    let make_intent = |role: &str, batch: &str, device: &str, route: Value| {
        json!({"roleId":role,"requestId":role,"sourceTaskId":"issue-chat","sourceDevice":"mac",
            "sourceRoute":route,"targetDevice":device,"title":role,"message":"Initial work",
            "roleDelegation":{"root":batch,"ancestors":["issue-chat"],"roles":["default",role],"rootDevice":"mac"},
            "issueDelegationGrant":{"userId":7,"rootTaskId":"issue-chat","root":batch}})
    };
    let mut target = make_intent("tester", "test-root", "mac", Value::Null);
    let mut trigger = make_intent("builder", "build-root", "remote", json!("mac"));
    match activation {
        IssueActivation::Legacy => {
            target
                .as_object_mut()
                .unwrap()
                .remove("issueDelegationGrant");
        }
        IssueActivation::Unbound | IssueActivation::Revised => {
            let binding = |id: &str| {
                json!({
                    "scope": super::stand_in_role_delegation::issue_coordination_scope(&origin).unwrap(),
                    "taskId":id,"operations":["status","continue"]
                })
            };
            // A reply can delegate in its own batch without granting coordination.
            target["issueDelegationGrant"]["coordination"] =
                if activation == IssueActivation::Unbound {
                    Value::Null
                } else {
                    binding("test")
                };
            trigger["issueDelegationGrant"]["coordination"] = binding("build");
        }
        IssueActivation::Prepared | IssueActivation::Stopped => {}
    }
    for (id, batch, intent, device) in [
        ("test", "test-root", &target, "mac"),
        ("build", "build-root", &trigger, "remote"),
    ] {
        store
            .reserve_stand_in_role_request(id, 7, batch, intent, 16)
            .unwrap();
        store
            .record_stand_in_role_task_address(id, 7, 0, device)
            .unwrap();
    }
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "test".into(),
        thread_id: Some("test-thread".into()),
        status: "done".into(),
        completed_at: Some(1),
        runtime_handle: json!({"origin":{"type":"stand_in_task","userId":7,"deviceId":"mac",
            "standInId":"tester","sourceTaskId":"issue-chat","roleDelegation":target["roleDelegation"]},
            "executionRequest":{"user_id":7,"standInDelegation":{"attempt":0,"userId":7,
                "sourceTaskId":"issue-chat","roleDelegation":target["roleDelegation"]}}}),
        ..Default::default()
    });
    if dynamic {
        handler.store.update_task("test", |link| {
            let (status, completed) =
                super::stand_in_task_results::stand_in_result_completion(link).unwrap();
            link.runtime_handle["standInResultReceipt"] = json!(
                super::stand_in_task_results::stand_in_result_command(link, completed, status)
            );
        });
    } else {
        target["followupRequestId"] = json!("after-build");
        target["message"] = json!("Run tests after the build");
        target["preparedCoordination"] = json!({"scope":super::stand_in_role_delegation::issue_coordination_scope(&origin).unwrap(),
        "triggerTaskId":"build","triggerRoot":"build-root","triggerAttempt":0});
        store
            .continue_stand_in_role_request("test", 7, "build-root", &target, Some(0))
            .unwrap();
    }
    let mut receipt = "build-result";
    assert!(store.stage_remote_stand_in_role_result("build", 7, 0,
        &json!({"taskId":"build","attempt":0,"status":"done","resultId":receipt,"conclusion":"Build finished"})).unwrap());
    let mut request: ExecutionRequest =
        serde_json::from_value(json!({"task_id":"issue-chat","origin":origin,"user_id":7,
            "runtime_command_id":receipt, "standInRoleResultTaskId":"build",
            "standInRoleResultAttempt":0, "standInRoleResultRoot":"build-root"}))
        .unwrap();
    let identity = crate::task_runtime::mcp::stand_in_identity(&request).unwrap();
    handler
        .stamp_stand_in_owner_request("issue-chat", &mut request, true, false)
        .unwrap();
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle = json!({"origin":origin});
        super::store_runtime_execution_request(&mut link.runtime_handle, &request);
    });
    let (tool, args) = if dynamic {
        (
            "delegate_role_task",
            json!({"taskId":"test","roleId":"tester","requestId":"first",
            "message":"Verify the actual API result"}),
        )
    } else {
        (
            "activate_prepared_role_task",
            json!({"taskId":"test","attempt":1}),
        )
    };
    let list = json!({"scope":"conversation"});
    if dynamic {
        assert!(handler
            .role_delegation_operation(&identity, "list_role_tasks", &list, Some(receipt))
            .await
            .is_err());
        // A valid completion with a known target ID is not a dispatch grant.
        assert_eq!(
            handler
                .role_delegation_operation(&identity, tool, &args, Some(receipt))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        let mut owner: ExecutionRequest =
            serde_json::from_value(json!({"task_id":"issue-chat","origin":origin,
            "user_id":7, "runtime_command_id":"trusted-issue-dispatch"}))
            .unwrap();
        handler
            .stamp_stand_in_owner_request("issue-chat", &mut owner, false, true)
            .unwrap();
        handler.store.update_task("issue-chat", |link| {
            super::store_runtime_execution_request(&mut link.runtime_handle, &owner);
            super::store_runtime_execution_request(&mut link.runtime_handle, &request);
        });
        // A callback cannot reuse the correct task ID with a different attempt.
        handler.store.update_task("issue-chat", |link| {
            link.runtime_handle["executionRequest"]["standInRoleResultAttempt"] = json!(1);
        });
        assert_eq!(
            handler
                .role_delegation_operation(&identity, "list_role_tasks", &list, Some(receipt))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        handler.store.update_task("issue-chat", |link| {
            link.runtime_handle["executionRequest"]["standInRoleResultAttempt"] = json!(0);
        });
        if activation == IssueActivation::Unbound && !reassign {
            // A later callback can create a task in its own batch, but cannot
            // add it to the trusted dispatch's cross-batch history.
            let mut late = target.clone();
            late["requestId"] = json!("later-test");
            store
                .reserve_stand_in_role_request("later-test", 7, "test-root", &late, 16)
                .unwrap();
            let mut attempt = args.clone();
            let mut denied = Vec::new();
            for id in ["later-test", "unknown"] {
                attempt["taskId"] = json!(id);
                let error = handler
                    .role_delegation_operation(&identity, tool, &attempt, Some(receipt))
                    .await
                    .unwrap_err();
                assert_eq!(error.code, "permission_denied");
                denied.push(error.message);
            }
            assert_eq!(denied[0], denied[1]);
            assert!(denied[0].contains("scope=conversation"));
        }
        let page = handler
            .role_delegation_operation(&identity, "list_role_tasks", &list, Some(receipt))
            .await
            .unwrap();
        let tasks = page["tasks"].as_array().unwrap();
        assert!(tasks.iter().all(|row| row["taskId"] != "later-test"));
        assert!(
            tasks
                .iter()
                .any(|row| row["taskId"] == "test" && row["status"] == "done"),
            "{page}"
        );
    }
    if activation == IssueActivation::Revised {
        let mut sibling = target.clone();
        sibling["requestId"] = json!("sibling");
        sibling["roleDelegation"]["root"] = json!("build-root");
        sibling["issueDelegationGrant"]["root"] = json!("build-root");
        sibling["issueDelegationGrant"]["coordination"]["taskId"] = json!("sibling");
        store
            .reserve_stand_in_role_request("sibling", 7, "build-root", &sibling, 16)
            .unwrap();
        // Both calls come from one callback. The ordinary revision commits first.
        store
            .record_remote_stand_in_role_result("build", 7, 0, "done", Some(receipt))
            .unwrap();
        trigger["followupRequestId"] = json!("revise-build");
        trigger["message"] = json!("Revise the build");
        let (revision, replayed) = store
            .continue_stand_in_role_request("build", 7, "build-root", &trigger, Some(0))
            .unwrap();
        assert!(!replayed);
        assert_eq!(revision["attempt"], 1);
        let mut retry = args.clone();
        retry["requestId"] = json!("new-id-for-old-result");
        let mut same_batch = args.clone();
        same_batch["taskId"] = json!("sibling");
        for (name, input) in [
            (tool, &args),
            (tool, &same_batch),
            (tool, &retry),
            ("list_role_tasks", &list),
            ("list_role_tasks", &json!({"scope":"prepared"})),
        ] {
            let error = handler
                .role_delegation_operation(&identity, name, input, Some(receipt))
                .await
                .unwrap_err();
            assert_eq!(error.code, "delegation_result_stale", "{}", error.message);
        }
        let unchanged = store.stand_in_role_request("test", 7).unwrap().unwrap();
        assert_eq!(unchanged["attempt"].as_u64().unwrap_or(0), 0);
        assert!(unchanged["coordinatedResult"].is_null());

        // Only the trigger and its receipt advance. Reuse the exact same target arguments.
        receipt = "revised-build-result";
        store
            .record_stand_in_role_task_address("build", 7, 1, "remote")
            .unwrap();
        assert!(store.stage_remote_stand_in_role_result("build", 7, 1,
            &json!({"taskId":"build","attempt":1,"status":"done","resultId":receipt,"conclusion":"Revised build finished"})).unwrap());
        request
            .extra
            .insert("runtime_command_id".into(), json!(receipt));
        request
            .extra
            .insert("standInRoleResultAttempt".into(), json!(1));
        handler.store.update_task("issue-chat", |link| {
            super::store_runtime_execution_request(&mut link.runtime_handle, &request);
        });
    }
    let mut duplicate = args.clone();
    if dynamic {
        duplicate["requestId"] = json!("regenerated");
        duplicate["message"] = json!("Reworded after a transport retry");
    }
    let gate = handler.task_send_gate("stand-in-processing:7");
    let guard = gate.lock().await;
    // Poll both futures under the held gate to force the same pending snapshot.
    let first = handler.role_delegation_operation(&identity, tool, &args, Some(receipt));
    let second = handler.role_delegation_operation(&identity, tool, &duplicate, Some(receipt));
    tokio::pin!(first, second);
    assert!(futures_util::poll!(first.as_mut()).is_pending());
    assert!(futures_util::poll!(second.as_mut()).is_pending());
    if !dynamic {
        assert_eq!(
            store.stand_in_role_request("test", 7).unwrap().unwrap()["pendingPreparedCoordination"]
                ["baseAttempt"],
            0
        );
    }
    if reassign {
        let project = origin["cloudProjectId"].as_str().unwrap();
        let issue = origin["loopItemId"].as_str().unwrap();
        let version = store.get_task(project, issue).unwrap().version;
        store
            .update_task(
                project,
                issue,
                serde_json::from_value(json!({"version":version,"assignee_user_id":8})).unwrap(),
            )
            .unwrap();
        drop(guard);
        assert_eq!(first.await.unwrap_err().code, "permission_denied");
        assert_eq!(second.await.unwrap_err().code, "permission_denied");
        let row = store.stand_in_role_request("test", 7).unwrap().unwrap();
        assert_eq!(row["attempt"].as_u64().unwrap_or(0), 0);
        if dynamic {
            assert_eq!(
                row["intent"]["issueDelegationGrant"],
                target["issueDelegationGrant"]
            );
            if activation == IssueActivation::Legacy {
                assert!(row["intent"]["issueDelegationGrant"].is_null());
            }
            assert!(handler
                .role_delegation_operation(&identity, "list_role_tasks", &list, Some(receipt))
                .await
                .is_err());
        } else {
            assert_eq!(row["pendingPreparedCoordination"]["baseAttempt"], 0);
        }
        return;
    }
    drop(guard);
    let first = first.await.unwrap();
    assert_eq!(first["alreadyAccepted"], false);
    assert_eq!(first["attempt"], 1);
    // The scheduler may have started the new native attempt before the replay.
    handler.store.update_task("test", |link| {
        link.status = "running".into();
        link.completed_at = None;
        link.runtime_handle["executionRequest"]["standInDelegation"]["attempt"] = json!(1);
    });
    let second = second.await.unwrap();
    assert_eq!(second["alreadyAccepted"], true);
    assert_eq!(second["attempt"], 1);
    let row = store.stand_in_role_request("test", 7).unwrap().unwrap();
    assert_eq!(row["attempt"], 1);
    if activation == IssueActivation::Stopped {
        handler.store.update_task("test", |link| {
            link.status = "done".into();
            link.completed_at = Some(2);
        });
        let prepared = json!({"scope": "prepared"});
        let list = || {
            handler.role_delegation_operation(
                &identity,
                "list_role_tasks",
                &prepared,
                Some(receipt),
            )
        };
        let visible = list().await.unwrap();
        assert_eq!(visible["tasks"][0]["taskId"], "test");
        assert_eq!(visible["tasks"][0]["attempt"], 1);
        assert!(store
            .request_stand_in_role_cancellation_with_completion(
                7,
                "mac",
                "issue-chat",
                "test-root",
                Some("test"),
                Some(1),
            )
            .unwrap()
            .is_empty());
        assert!(store.issue_role_attempt_stopped(7, "test", 1).unwrap());
        assert_eq!(
            store.stand_in_role_request("test", 7).unwrap().unwrap(),
            row
        );
        assert_eq!(list().await.unwrap()["tasks"], json!([]));
    }
    if matches!(
        activation,
        IssueActivation::Legacy | IssueActivation::Prepared
    ) {
        // Replaying an accepted handoff is a read, even after the source starts rework.
        store
            .record_remote_stand_in_role_result("build", 7, 0, "done", Some(receipt))
            .unwrap();
        trigger["followupRequestId"] = json!("later-revision");
        store
            .continue_stand_in_role_request("build", 7, "build-root", &trigger, Some(0))
            .unwrap();
        let original = handler
            .role_delegation_operation(&identity, tool, &duplicate, Some(receipt))
            .await
            .unwrap();
        assert_eq!(original, second);
        assert_eq!(
            store.stand_in_role_request("test", 7).unwrap().unwrap(),
            row
        );
    }
    if dynamic {
        // A retry cannot deliver or overwrite a later, still pending result.
        handler.store.update_task("test", |link| {
            link.status = "done".into();
            link.completed_at = Some(2);
            link.runtime_handle["standInResultReceipt"] = Value::Null;
        });
        let replay = handler
            .role_delegation_operation(&identity, tool, &duplicate, Some(receipt))
            .await
            .unwrap();
        assert_eq!(replay, second);
        assert!(
            handler.local_task_link("test").unwrap().runtime_handle["standInResultReceipt"]
                .is_null()
        );
        assert_eq!(row["intent"]["message"], "Verify the actual API result");
        assert_eq!(
            row["intent"]["issueDelegationGrant"]["coordination"]["taskId"],
            "test"
        );
        assert_eq!(row["coordinatedResult"]["receipt"], receipt);
        assert_eq!(
            row["coordinatedResult"]["triggerAttempt"],
            u64::from(activation == IssueActivation::Revised)
        );
        assert_eq!(row["root"], "test-root");
        assert_eq!(
            handler
                .local_task_link("test")
                .unwrap()
                .thread_id
                .as_deref(),
            Some("test-thread")
        );

        // Cancellation during a cloud lookup invalidates the pending handoff.
        let parent = handler.local_task_link("issue-chat").unwrap();
        let settings = store.read_personal_stand_in(7, "mac").unwrap();
        let recheck =
            || handler.recheck_pending_issue_result(&store, "test", &row, &parent, &settings);
        recheck().unwrap();
        store
            .request_stand_in_role_cancellation(7, "mac", "issue-chat", "test-root", Some("test"))
            .unwrap();
        assert!(recheck().is_err());
        assert!(handler
            .role_delegation_operation(&identity, tool, &duplicate, Some(receipt))
            .await
            .is_err());
        return;
    }
    assert_eq!(row["intent"]["message"], "Run tests after the build");
    assert_eq!(row["preparedCoordination"]["activatedReceipt"], receipt);
    assert!(row["pendingPreparedCoordination"].is_null());
    if activation == IssueActivation::Prepared {
        // A retry is a different execution of the already accepted instruction.
        store
            .record_stand_in_role_route_failure("test", 7, 1, "role_unavailable", false)
            .unwrap();
        assert!(store.retry_stand_in_role_request("test", 7, 1).unwrap());
        let retry = store.stand_in_role_request("test", 7).unwrap().unwrap();
        assert_eq!(retry["attempt"], 2);
        let replay = handler
            .role_delegation_operation(&identity, tool, &args, Some(receipt))
            .await
            .unwrap();
        assert_eq!(replay, second);
        let wrong = json!({"taskId":"test","attempt":2});
        assert!(handler
            .role_delegation_operation(&identity, tool, &wrong, Some(receipt))
            .await
            .is_err());
        assert_eq!(
            store.stand_in_role_request("test", 7).unwrap().unwrap(),
            retry
        );
    }
}

#[tokio::test]
async fn reassignment_during_launch_wait_invalidates_the_verified_issue() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut origin, mut settings) = paused_issue_fixture(root.path());
    settings["roles"][0]["enabled"] = json!(true);
    settings["roles"][0]["collaboration"]["policy"]["automatic"] = json!(true);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    origin["deviceId"] = json!("mac");
    origin["trigger"] = json!("assignment");
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle = json!({"origin":origin,"executionRequest":{"user_id":7}});
    });
    let identity = super::stand_in_task_permissions::issue_conversation_identity(&origin);
    handler
        .store
        .bind_issue_conversation(&identity, "issue-chat")
        .unwrap();
    let connection = ConnectionConfig {
        backend_url: "https://example.invalid".into(),
        auth_token: "fixture".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    *handler.verified_connection_owner.lock().unwrap() = Some((
        super::runtime_owner::connection_owner_key(&connection),
        Some(7),
    ));
    *handler.backend_connection.lock().unwrap() = Some(connection);
    let branch = json!({"root":"root","ancestors":["issue-chat"]});
    let intent = json!({"roleId":"tester","sourceTaskId":"issue-chat","sourceDevice":"mac",
        "targetDevice":"mac","roleDelegation":branch,
        "issueDelegationGrant":{"userId":7,"rootTaskId":"issue-chat","root":"root"}});
    store
        .reserve_stand_in_role_request("test", 7, "root", &intent, 16)
        .unwrap();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "test".into(),
        status: "done".into(),
        runtime_handle: json!({"origin":{"type":"stand_in_task","userId":7,"deviceId":"mac",
            "standInId":"tester","sourceTaskId":"issue-chat","roleDelegation":branch},
            "executionRequest":{"user_id":7,"standInDelegation":{"attempt":0}}}),
        ..Default::default()
    });
    handler
        .verify_saved_issue_role_launch("test")
        .await
        .unwrap();
    let gate = handler.task_send_gate("test");
    let guard = gate.lock().await;
    let turn = SpawnTurnRequest::new("test".into(), "codex".into(), ExecutionRequest::default());
    let slots = handler.restore_startup_semaphore.available_permits();
    let mut permit = None;
    let launch = handler.verify_issue_role_handoff(&turn, true, &mut permit);
    tokio::pin!(launch);
    assert!(futures_util::poll!(launch.as_mut()).is_pending());
    assert_eq!(handler.restore_startup_semaphore.available_permits(), slots);
    let project = origin["cloudProjectId"].as_str().unwrap();
    let issue = origin["loopItemId"].as_str().unwrap();
    let version = store.get_task(project, issue).unwrap().version;
    store
        .update_task(
            project,
            issue,
            serde_json::from_value(json!({"version":version,"assignee_user_id":8})).unwrap(),
        )
        .unwrap();
    drop(guard);
    let error = launch
        .await
        .err()
        .expect("A stale launch grant must be rejected");
    assert_eq!(error.code, "permission_denied");
    assert_eq!(error.message, "Issue is no longer assigned to you");
    assert_eq!(handler.restore_startup_semaphore.available_permits(), slots);
}

#[tokio::test]
async fn remote_issue_admission_rechecks_policy_after_reading_account_permissions() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut origin, mut settings) = paused_issue_fixture(root.path());
    settings["roles"][0]["enabled"] = json!(true);
    settings["roles"][0]["collaboration"]["policy"]["automatic"] = json!(true);
    let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    origin["deviceId"] = json!("mac");
    origin["trigger"] = json!("assignment");
    handler.store.update_task("issue-chat", |link| {
        link.runtime = "codex".into();
        link.runtime_handle = json!({
            "origin":origin,"executionRequest":{"user_id":7,"runtime_command_id":"turn"}
        });
    });
    let issue = super::stand_in_task_permissions::issue_conversation_identity(&origin);
    handler
        .store
        .bind_issue_conversation(&issue, "issue-chat")
        .unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend_url = format!("http://{}", listener.local_addr().unwrap());
    let connection = ConnectionConfig {
        backend_url: backend_url.clone(),
        auth_token: "fixture".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    *handler.verified_connection_owner.lock().unwrap() = Some((
        super::runtime_owner::connection_owner_key(&connection),
        Some(7),
    ));
    *handler.backend_connection.lock().unwrap() = Some(connection.clone());
    let actor = handler.local_task_link("issue-chat").unwrap();
    let branch =
        super::stand_in_role_delegation::delegation_metadata(&actor, "@owner", "@primary").unwrap();
    let branch_root = branch["root"].as_str().unwrap();
    let id = super::stand_in_tasks::primary_task_id(7, "issue-chat", "request");
    let mut intent = json!({
        "userId":7,"sourceTaskId":"issue-chat","sourceDevice":"mac","sourceRoute":"mac",
        "targetDevice":"other","backendUrl":backend_url,"roleId":"@primary",
        "requestId":"request","title":"Review","message":"Work",
        "roleDelegation":branch,"execution":{"deviceId":"other"}
    });
    intent[super::stand_in_role_delegation::ISSUE_GRANT] = handler
        .issue_delegation_grant(7, "issue-chat", branch_root)
        .unwrap();
    store
        .reserve_stand_in_role_request(&id, 7, branch_root, &intent, 16)
        .unwrap();
    let mut request = json!({"userId":7,"taskId":id,"intent":intent});
    assert_eq!(
        handler.verify_remote_role_task(&request).await.unwrap()["verified"],
        true
    );

    settings["roles"][0]["channelTaskPolicy"] = json!({"issue":{"crossDevice":false}});
    let path = handler.task_store_path.clone();
    let account = axum::Router::new().route(
        "/api/v1/personal-assistant",
        axum::routing::get(move || {
            let path = path.clone();
            let settings = settings.clone();
            async move {
                LocalTaskStore::open(path.as_ref())
                    .unwrap()
                    .save_personal_stand_in(7, "mac", settings)
                    .unwrap();
                axum::Json(json!({
                    "roleId":"default","taskPermissions":{"permissionMode":"workspace-write"}
                }))
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, account).await.unwrap() });
    request["resolveTaskPermissions"] = json!(true);
    let error = handler.verify_remote_role_task(&request).await.unwrap_err();
    assert_eq!(error.code, "stand_in_busy");
    assert_eq!(
        store.read_personal_stand_in(7, "mac").unwrap()["roles"][0]["channelTaskPolicy"]["issue"]
            ["crossDevice"],
        false
    );
    let error = handler.verify_remote_role_task(&request).await.unwrap_err();
    assert_eq!(error.code, "issue_channel_cross_device_disabled");
    request["resolveTaskPermissions"] = json!(false);
    request["requireIssueCrossDevice"] = json!(false);
    let proof = handler.verify_remote_role_task(&request).await.unwrap();
    assert_eq!(proof["verified"], true);
    assert_eq!(proof["roleGrantAuthorized"], true);
    request
        .as_object_mut()
        .unwrap()
        .remove("requireIssueCrossDevice");
    server.abort();

    // The source can now deny a new launch, while the destination still owns
    // an admitted attempt whose first acknowledgement never reached the source.
    let mut target = issue_handler(&root.path().join("other"), "other");
    target.store = RuntimeWorkStore::new(root.path().join("target-runtime.json"));
    target.task_store_path = Arc::new(root.path().join("target-tasks.sqlite"));
    *target.verified_connection_owner.lock().unwrap() = Some((
        super::runtime_owner::connection_owner_key(&connection),
        Some(7),
    ));
    *target.backend_connection.lock().unwrap() = Some(connection);
    target.upsert_local_task(RuntimeTaskLink {
        local_task_id: id.clone(),
        status: "done".into(),
        runtime_handle: json!({
            "origin":{"type":"stand_in_task","userId":7,"deviceId":"other",
                "standInId":"@primary","sourceTaskId":"issue-chat","sourceDeviceId":"mac",
                "roleDelegation":branch},
            "executionRequest":{"user_id":7}
        }),
        ..Default::default()
    });
    let target_store = LocalTaskStore::open(target.task_store_path.as_ref()).unwrap();
    target_store
        .reserve_verified_stand_in_role_request(&id, 7, branch_root, &intent, 16, 0)
        .unwrap();
    let receipt = target.accept_remote_role_task(&request).await.unwrap();
    assert_eq!(
        receipt,
        json!({"accepted":true,"taskId":id,"deviceId":"other","status":"done",
            "attempt":0,"alreadyExists":true})
    );
    assert_eq!(
        target_store.stand_in_role_request(&id, 7).unwrap().unwrap()["taskAddress"],
        json!({"deviceId":"other","taskId":id})
    );
}

#[tokio::test]
async fn issue_delegation_rechecks_current_source_and_lists_enabled_roles() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut origin, mut settings) = paused_issue_fixture(root.path());
    settings["roles"][0]["enabled"] = json!(true);
    settings["roles"][0]["collaboration"]["policy"]["automatic"] = json!(true);
    let mut specialist = crate::test_env::stand_in_role("mac");
    specialist["id"] = json!("specialist");
    specialist["name"] = json!("Dev Assistant");
    specialist["prompt"] = json!("Fix code and run tests");
    specialist["enabled"] = json!(true);
    specialist["taskPermissions"] =
        json!({"permissionMode": "full-access", "commandApproval": "ai"});
    let mut paused = crate::test_env::stand_in_role("mac");
    paused["id"] = json!("paused-specialist");
    paused["enabled"] = json!(false);
    settings["roles"].as_array_mut().unwrap().push(specialist);
    settings["roles"].as_array_mut().unwrap().push(paused);
    let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    origin["deviceId"] = json!("mac");
    origin["askBeforeAct"] = json!(true);
    origin["trigger"] = json!("assignment");
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle = json!({"origin":origin,"executionRequest":{"user_id":7,"runtime_command_id":"turn"}});
    });
    let actor = handler.local_task_link("issue-chat").unwrap();
    // Unbound or superseded Issue conversations cannot delegate specialist tasks.
    assert!(handler
        .validate_issue_delegation_context(&store, &actor, &settings, 7)
        .await
        .is_err());
    let issue_identity = super::stand_in::stand_in_issue_identity(
        &json!({
            "userId": 7,
            "id": origin["standInId"],
            "projectStore": origin["projectStore"],
            "projectId": origin["cloudProjectId"],
        }),
        &json!({"id": origin["loopItemId"]}),
    );
    handler
        .store
        .bind_issue_conversation(&issue_identity, "issue-chat")
        .unwrap();
    let request: ExecutionRequest =
        serde_json::from_value(json!({"task_id":"issue-chat","origin":origin})).unwrap();
    let identity = crate::task_runtime::mcp::stand_in_identity(&request).unwrap();
    let listed = handler
        .role_delegation_operation(&identity, "list_delegate_roles", &json!({}), Some("turn"))
        .await
        .unwrap();
    assert_eq!(listed["roles"].as_array().unwrap().len(), 1);
    assert_eq!(listed["roles"][0]["id"], "specialist");
    assert_eq!(
        listed["roles"][0]["responsibilities"],
        "Fix code and run tests"
    );
    assert!(handler
        .read_stand_in_conversations(&identity, "read_task", &json!({"taskId":"issue-chat"}))
        .await
        .is_err());
    // Disabled roles cannot be delegated.
    assert!(handler
        .role_delegation_operation(
            &identity,
            "delegate_role_task",
            &json!({"roleId":"paused-specialist","requestId":"bad","title":"Fix","message":"Work"}),
            Some("turn"),
        )
        .await
        .is_err());
    let issue = handler
        .validate_issue_delegation_context(&store, &actor, &settings, 7)
        .await
        .unwrap();
    assert_eq!(issue["title"], "Review");
    let connection = ConnectionConfig {
        backend_url: "https://example.invalid".into(),
        auth_token: "fixture".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    *handler.backend_connection.lock().unwrap() = Some(connection);
    let branch = json!({"root":"issue-root","ancestors":["issue-chat"],
        "roles":["default","@primary"],"rootDevice":"mac"});
    let child_origin = json!({"type":"stand_in_task","standInId":"@primary","userId":7,
        "sourceTaskId":"issue-chat","deviceId":"mac","roleDelegation":branch});
    let mut receipt = json!({"sourceTaskId":"issue-chat","sourceDevice":"mac","targetDevice":"mac",
        "roleId":"@primary","roleDelegation":branch});
    receipt[super::stand_in_role_delegation::ISSUE_GRANT] = handler
        .issue_delegation_grant(7, "issue-chat", "issue-root")
        .unwrap();
    store
        .reserve_stand_in_role_request("child", 7, "issue-root", &receipt, 16)
        .unwrap();
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "child".into(),
        runtime_handle: json!({"origin":child_origin,"executionRequest":{
            "user_id":7,"runtime_command_id":"child-turn","standInDelegation":{
                "userId":7,"sourceTaskId":"issue-chat","roleDelegation":branch,
                "roleDirectory":[{"id":"remote","name":"Remote","enabled":true,"executionDeviceId":"other"}]
            }
        }}),
        ..Default::default()
    });
    let request: ExecutionRequest =
        serde_json::from_value(json!({"task_id":"child","origin":child_origin})).unwrap();
    let child = crate::task_runtime::mcp::stand_in_identity(&request).unwrap();
    let find_role = |list: &Value, id: &str| {
        list["roles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|role| role["id"] == id)
            .unwrap()["available"]
            .clone()
    };
    let enabled = handler
        .role_delegation_operation(
            &child,
            "list_delegate_roles",
            &json!({}),
            Some("child-turn"),
        )
        .await
        .unwrap();
    assert_eq!(find_role(&enabled, "remote"), true);
    let mut settings = settings;
    settings["roles"][0]["channelTaskPolicy"] = json!({"issue":{"crossDevice":false}});
    let mut disabled_source = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let restricted = handler
        .role_delegation_operation(
            &child,
            "list_delegate_roles",
            &json!({}),
            Some("child-turn"),
        )
        .await
        .unwrap();
    assert_eq!(find_role(&restricted, "remote"), false);
    assert_eq!(find_role(&restricted, "specialist"), true);
    let error = handler
        .role_delegation_operation(
            &child,
            "delegate_role_task",
            &json!({"roleId":"remote","requestId":"remote-ineligible","title":"Fix","message":"Work"}),
            Some("child-turn"),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "issue_channel_cross_device_disabled");
    let requests = store
        .role_requests_for_conversation(7, "mac", "issue-chat")
        .unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].0, "child");

    disabled_source["roles"][0]["enabled"] = json!(false);
    let disabled_source = store
        .save_personal_stand_in(7, "mac", disabled_source)
        .unwrap();
    assert!(handler
        .validate_issue_delegation_context(&store, &actor, &disabled_source, 7)
        .await
        .is_err());
}

#[tokio::test]
async fn issue_review_recovers_the_published_reply_and_stops_after_tag_revocation() {
    use crate::task_runtime::personal_stand_in::training_memory_scope;
    let root = tempfile::tempdir().unwrap();
    let (handler, store, origin, mut settings) = paused_issue_fixture(root.path());
    let project = origin["cloudProjectId"].as_str().unwrap();
    let issue = origin["loopItemId"].as_str().unwrap();
    settings["roles"][0]["enabled"] = json!(true);
    settings["roles"][0]["selfLearningEnabled"] = json!(true);
    settings["roles"][0]["collaboration"]["tags"] = json!(["qa"]);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let set_tags = |tags: Value| {
        let version = store.get_task(project, issue).unwrap().version;
        store
            .update_task(
                project,
                issue,
                serde_json::from_value(json!({"version":version,"tags":tags})).unwrap(),
            )
            .unwrap();
    };
    set_tags(json!(["qa"]));
    store
        .bind_task(
            project,
            Some(issue),
            None,
            serde_json::from_value(json!({"deviceId":"mac","taskId":"issue-chat"})).unwrap(),
            None,
        )
        .unwrap();
    let source = handler
        .training_connection_sources(&store, 7)
        .unwrap()
        .pop()
        .unwrap()["source"]
        .clone();
    let comment = |actor: &str, body: &str, parent: Option<&str>| {
        store.create_comment(&serde_json::from_value(json!({
        "project_id":project,"task_id":issue,"sender_type":"user","sender_id":actor,"sender_name":"Same display name",
        "content":body,"metadata":{},"reply_to_message_id":parent
    })).unwrap()).unwrap()
    };
    let scene = comment("8", "What time?", None);
    let mut request = ExecutionRequest {
        subtask_id: "subtask".into(),
        ..Default::default()
    };
    request.extra.insert("origin".into(), origin.clone());
    request
        .extra
        .insert("issue_comment_trigger_id".into(), json!(scene.message_id));
    request.extra.insert(
        "standInDeliveryContext".into(),
        json!({"issueSource":source,"roleDeviceId":"mac","ghostVersion":"version-at-generation"}),
    );
    request.extra.insert(
        "additionalContext".into(),
        json!({"wework.stand-in.memories":{"value":"current memory"}}),
    );
    let witness = crate::task_runtime::mcp::begin_stand_in_turn_witness(&mut request).unwrap();
    crate::task_runtime::mcp::bind_stand_in_turn_context(&request, "native");
    let turn = json!({"origin":origin,"turn":"native","triggerCommentId":scene.message_id});
    let link = RuntimeTaskLink {
        runtime_handle: json!({"turnIdsBySubtask":{"subtask":"native"}}),
        ..Default::default()
    };
    let snapshot =
        super::super::stand_in_issue_training::issue_delivery_at_completion(&link, &turn, &request)
            .unwrap();
    drop(witness);
    assert_eq!(snapshot["ghostVersion"], "version-at-generation");
    assert_eq!(
        snapshot["memoryVersion"],
        format!("{:x}", Sha256::digest("current memory"))
    );
    let report = json!({"origin":origin,"body":"Tuesday","messageId":"client-id","publicTurn":{"trainingDelivery":snapshot}});
    handler
        .publish_public_issue_reply("issue-chat", &report)
        .await
        .unwrap();
    let published = store
        .list_comments(project, issue, 0)
        .unwrap()
        .pop()
        .unwrap();
    assert_ne!(published.message_id, "client-id");
    let followup = comment("7", "I meant Thursday", Some(&published.message_id));
    // Older local clients can explicitly declare assistant origin before native verification.
    let forwarded = store.create_comment(&serde_json::from_value(json!({
        "project_id":project,"task_id":issue,"sender_type":"user","sender_id":"7","sender_name":"Same display name",
        "content":"Forwarded draft","metadata":{"assistant_source":{"taskId":"other"}},"reply_to_message_id":published.message_id
    })).unwrap()).unwrap();
    let page = handler
        .issue_training_page(&store, 7, "default", &source, 0..i64::MAX, None)
        .await
        .unwrap();
    let messages = page["messages"].as_array().unwrap();
    let find = |id: &str| messages.iter().find(|m| m["id"] == id).unwrap();
    assert_eq!(find(&scene.message_id)["author"], "participant");
    assert_eq!(find(&published.message_id)["author"], "assistant");
    assert_eq!(
        find(&published.message_id)["quotedMessageId"],
        scene.message_id
    );
    assert_eq!(find(&followup.message_id)["author"], "owner");
    assert_eq!(find(&forwarded.message_id)["author"], "unknown");
    assert_eq!(
        find(&followup.message_id)["topicId"],
        find(&scene.message_id)["topicId"]
    );
    assert_eq!(
        find(&followup.message_id)["quotedMessageId"],
        published.message_id
    );
    let scope = training_memory_scope(&source);
    let saved = store.save_verified_training_memory(7,"mac",json!({"scope":scope,"content":"Confirm the day",
      "evidence":{"taskId":"source","messageId":followup.message_id,"observedAt":chrono::Utc::now().timestamp_millis(),
        "trainingCase":{"kind":"correction","source":source,"roleId":"default","actualMessageId":published.message_id,
          "sceneMessageId":scene.message_id,"expectedAuthor":"owner"}}})).unwrap();
    assert_eq!(saved["content"], "Confirm the day");
    let visible = handler
        .visible_issue_review_sources(&store, 7, "default")
        .await
        .unwrap();
    assert_eq!(visible.len(), 1);
    let report = || {
        store
            .stand_in_rework_report(7, "mac", "default", "mac", &visible)
            .unwrap()
    };
    assert_eq!(report()["confirmedReworkRequests"], 1);
    set_tags(json!([]));
    assert_eq!(report()["confirmedReworkRequests"], 0);
    assert!(handler
        .visible_issue_review_sources(&store, 7, "default")
        .await
        .unwrap()
        .is_empty());
    assert!(handler
        .issue_training_page(&store, 7, "default", &source, 0..i64::MAX, None)
        .await
        .is_err());
    assert!(store
        .recall_stand_in_memories(7, "mac", Some("default"), Some(&scope))
        .unwrap()
        .is_empty());
    assert!(store
        .stand_in_management_memories(7, "mac", None)
        .unwrap()
        .iter()
        .all(|row| row["content"] != "Confirm the day"));
    set_tags(json!(["qa"]));
    store
        .archive_project(project, store.get_project(project).unwrap().version)
        .unwrap();
    assert_eq!(report()["confirmedReworkRequests"], 0);
    assert!(handler
        .visible_issue_review_sources(&store, 7, "default")
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn cloud_issue_review_rechecks_the_actor_and_keeps_only_correction_references() {
    use crate::task_runtime::personal_stand_in::training_memory_scope;
    use axum::{routing::get, Json, Router};
    let root = tempfile::tempdir().unwrap();
    let (mut handler, store, mut origin, mut settings) = paused_issue_fixture(root.path());
    origin["projectStore"] = json!("cloud");
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle["origin"] = origin.clone()
    });
    let role = &mut settings["roles"][0];
    role["enabled"] = json!(true);
    role["selfLearningEnabled"] = json!(true);
    role["collaboration"]["projects"][0]["store"] = json!("cloud");
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let project = origin["cloudProjectId"].as_str().unwrap();
    let issue = origin["loopItemId"].as_str().unwrap();
    let actor = Arc::new(std::sync::atomic::AtomicI64::new(7));
    let live = Arc::clone(&actor);
    let view = json!({"id":issue,"cloud_project_id":project});
    let stamp = (chrono::Utc::now() + chrono::Duration::seconds(2))
        .naive_utc()
        .format("%Y-%m-%dT%H:%M:%S%.f")
        .to_string();
    let comments = (0..100).map(|id|json!({"id":id.to_string(),"body":"Visible issue reply","created_at":stamp,
        "actor_user_id":"7","generation_source":"human","publication_source":"human","confirmation_state":"not_required"})).collect::<Vec<_>>();
    let router = Router::new()
        .route(
            "/api/devices/runtime-owner",
            get(move || {
                let id = live.load(std::sync::atomic::Ordering::SeqCst);
                async move { Json(json!({"id":id})) }
            }),
        )
        .route(
            &format!("/api/v1/loop-items/{issue}"),
            get(move || {
                let value = view.clone();
                async move { Json(value) }
            }),
        )
        .route(
            &format!("/api/v1/cloud-projects/{project}/loop-items/{issue}/activity-comments"),
            get(move || {
                let rows = comments.clone();
                async move { Json(rows) }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: format!("http://{}", listener.local_addr().unwrap()),
        auth_token: "wg-test".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    })));
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    assert!(handler
        .visible_issue_review_sources(&store, 7, "default")
        .await
        .unwrap()
        .is_empty());
    let source = handler
        .training_connection_sources(&store, 7)
        .unwrap()
        .pop()
        .unwrap()["source"]
        .clone();
    let page = handler
        .issue_training_page(&store, 7, "default", &source, 0..i64::MAX, None)
        .await
        .unwrap();
    assert_eq!(page["messages"].as_array().unwrap().len(), 100);
    assert_eq!(page["messages"][0]["author"], "owner");
    assert!(page["coverageGap"].is_object());
    let scope = training_memory_scope(&source);
    let reviewed=store.save_verified_training_memory(7,"mac",json!({"scope":scope,"content":"Private cloud text",
        "evidence":{"taskId":"source","messageId":"f","observedAt":chrono::Utc::now().timestamp_millis(),
            "trainingCase":{"kind":"correction","roleId":"default","source":source,"actualMessageId":"a","sceneMessageId":"q","expectedAuthor":"owner"}}})).unwrap();
    assert_eq!(reviewed["textRetained"], false);
    assert!(store
        .stand_in_management_memories(7, "mac", None)
        .unwrap()
        .is_empty());
    assert_eq!(
        handler
            .visible_issue_review_sources(&store, 7, "default")
            .await
            .unwrap()
            .len(),
        1
    );
    actor.store(8, std::sync::atomic::Ordering::SeqCst);
    assert!(handler
        .visible_issue_review_sources(&store, 7, "default")
        .await
        .unwrap()
        .is_empty());
    assert!(handler
        .issue_training_page(&store, 7, "default", &source, 0..i64::MAX, None)
        .await
        .is_err());
    server.abort();
}

#[tokio::test]
async fn queued_stand_in_turns_recheck_current_issue_execution_permission() {
    use axum::{routing::get, Json, Router};

    let root = tempfile::tempdir().unwrap();
    let (mut handler, _, mut origin, _) = paused_issue_fixture(root.path());
    origin["projectStore"] = json!("cloud");
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle["origin"] = origin.clone()
    });
    let mut request = ExecutionRequest::default();
    request.extra.insert("origin".into(), origin.clone());
    let issue = Arc::new(Mutex::new(json!({
        "cloud_project_id":origin["cloudProjectId"],"permissions":{"execute":true}
    })));
    let current = issue.clone();
    let router = Router::new()
        .route("/api/users/me", get(|| async { Json(json!({"id":7})) }))
        .route(
            &format!(
                "/api/v1/loop-items/{}",
                origin["loopItemId"].as_str().unwrap()
            ),
            get(move || {
                let value = current.lock().unwrap().clone();
                async move { Json(value) }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
        backend_url: format!("http://{}", listener.local_addr().unwrap()),
        auth_token: "test".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    })));
    let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    handler
        .validate_project_coordinator_request(&request)
        .await
        .unwrap();
    for permission in [json!(false), Value::Null] {
        issue.lock().unwrap()["permissions"]["execute"] = permission;
        assert_eq!(
            handler
                .validate_project_coordinator_request(&request)
                .await
                .unwrap_err(),
            "Issue execution permission is unavailable"
        );
    }
    issue.lock().unwrap()["permissions"]["execute"] = json!(true);
    handler
        .validate_project_coordinator_request(&request)
        .await
        .unwrap();
    server.abort();
}

#[tokio::test]
async fn a_public_issue_request_cannot_change_its_trusted_origin_kind() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = issue_handler(root.path(), "mac");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["roles"] = json!([crate::test_env::stand_in_role("mac")]);
    settings["roles"][0]["enabled"] = json!(true);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let origin = json!({"type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,"runtimeTaskId":"issue-chat","userId":7,"standInId":"default","projectStore":"cloud","cloudProjectId":"project","loopItemId":"one"});
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "issue-chat".into(),
        runtime_handle: json!({"origin":origin}),
        ..Default::default()
    });
    for key in ["type", "initiatedBy"] {
        let mut request = ExecutionRequest::default();
        let mut untrusted = origin.clone();
        untrusted[key] = json!("different-kind");
        request.extra.insert("origin".into(), untrusted);
        assert_eq!(
            handler
                .validate_stand_in_issue_request(&request)
                .await
                .unwrap_err(),
            "Issue conversation owner does not match"
        );
    }
}

#[test]
fn a_failed_outbox_write_never_exposes_an_uncommitted_reply() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("state/runtime.json");
    fs::create_dir_all(&path).unwrap();
    let mut handler = issue_handler(root.path(), "mac");
    handler.store = RuntimeWorkStore::new(path.clone());
    let origin = json!({"type":"issue_dispatch","initiatedBy":"stand_in"});
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "issue-chat".into(),
        thread_id: Some("parent".into()),
        runtime_handle: json!({"lastTurnId":"turn","origin":origin,"standInPublicTurn":{"thread":"parent","turn":"turn","generation":0,"origin":origin}}),
        ..Default::default()
    });
    // The conflicting index directory forces a real atomic replacement failure.
    handler.persist_public_issue_reply("issue-chat", &json!({"method":"item/completed","params":{"threadId":"parent","turnId":"turn","item":{"id":"reply","type":"agentMessage","phase":"commentary","text":"Received"}}}).into());
    assert!(handler
        .local_task_link("issue-chat")
        .unwrap()
        .runtime_handle["standInIssueReplies"]
        .is_null());
}

#[test]
fn autonomous_group_turn_only_queues_start_and_final_output() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = issue_handler(root.path(), "mac");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id: "issue-chat".into(),
        thread_id: Some("parent".into()),
        runtime_handle: json!({
            "lastTurnId":"turn",
            "origin":{"type":"issue_dispatch","dispatchRole":"member",
                "dispatchId":"dispatch","cloudProjectId":"project","loopItemId":"one"}
        }),
        ..Default::default()
    });
    handler.persist_public_issue_reply(
        "issue-chat",
        &json!({"method":"turn/started","params":{"threadId":"parent","turnId":"turn"}}).into(),
    );
    for (phase, text) in [
        ("commentary", "Routine progress"),
        ("final_answer", "Finished"),
    ] {
        handler.persist_public_issue_reply(
            "issue-chat",
            &json!({"method":"item/completed","params":{"threadId":"parent","turnId":"turn",
                "item":{"id":phase,"type":"agentMessage","phase":phase,"text":text}}})
            .into(),
        );
    }
    let link = handler.local_task_link("issue-chat").unwrap();
    let reports = link.runtime_handle["standInIssueReplies"]
        .as_object()
        .unwrap();
    assert_eq!(reports.len(), 2);
    assert_eq!(reports["turn"]["body"], "开始处理");
    assert_eq!(reports["turn"]["phase"], "start");
    assert!(reports
        .values()
        .any(|report| report["phase"] == "output" && report["body"] == "Finished"));
}

#[test]
fn public_issue_replies_are_distinct_durable_messages_not_turn_aggregates() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = issue_handler(root.path(), "mac");
    let path = root.path().join("runtime.json");
    handler.store = RuntimeWorkStore::new(path.clone());
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id:"issue-chat".into(), thread_id:Some("parent".into()),
        runtime_handle:json!({"lastTurnId":"turn", "origin":{"type":"issue_dispatch","initiatedBy":"stand_in","userId":7,"standInId":"review","loopItemId":"one","humanAssignmentId":"first"}}),
        ..Default::default()
    });
    handler.persist_public_issue_reply(
        "issue-chat",
        &json!({"method":"turn/started","params":{"threadId":"parent","turnId":"turn"}}).into(),
    );
    let notification = |id: &str, thread: &str, kind: &str, phase: &str| {
        CodexNotification::from(json!({
            "method":"item/completed","params":{"threadId":thread,"turnId":"turn","item":{"id":id,"type":kind,"phase":phase,"text":id}}
        }))
    };
    for id in ["Received", "Result", "Result"] {
        handler.persist_public_issue_reply(
            "issue-chat",
            &notification(id, "parent", "agentMessage", "commentary"),
        );
    }
    for (id, thread, kind, phase) in [
        ("Child raw result", "child", "agentMessage", "final_answer"),
        ("Tool log", "parent", "commandExecution", "commentary"),
        ("Reasoning", "parent", "agentMessage", "analysis"),
    ] {
        handler.persist_public_issue_reply("issue-chat", &notification(id, thread, kind, phase));
    }
    // A reassignment cannot relabel an old turn's late output with its new grant.
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle["origin"]["humanAssignmentId"] = json!("second")
    });
    handler.persist_public_issue_reply(
        "issue-chat",
        &notification("Late", "parent", "agentMessage", "final_answer"),
    );
    let reopened = RuntimeWorkStore::new(path);
    let link = reopened.get_task("issue-chat").unwrap();
    let reports = link.runtime_handle["standInIssueReplies"]
        .as_object()
        .unwrap();
    assert_eq!(reports.len(), 3);
    assert_eq!(
        reports
            .values()
            .map(|report| report["body"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["Received", "Result", "Late"]
    );
    assert!(reports
        .values()
        .all(|report| report["origin"]["humanAssignmentId"] == "first"));
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle["origin"]["type"] = json!("stand_in_identity")
    });
    handler.persist_public_issue_reply(
        "issue-chat",
        &json!({"method":"turn/started","params":{"threadId":"parent","turnId":"turn"}}).into(),
    );
    handler.persist_public_issue_reply(
        "issue-chat",
        &notification("Private", "parent", "agentMessage", "final_answer"),
    );
    assert_eq!(
        handler
            .local_task_link("issue-chat")
            .unwrap()
            .runtime_handle["standInIssueReplies"]
            .as_object()
            .unwrap()
            .len(),
        3
    );
}

#[test]
fn issue_conversations_reuse_history_but_reassignment_is_a_new_wakeup() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = issue_handler(root.path(), "mac");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    let config = json!({"id":"review","userId":7,"projectId":"project","projectStore":"cloud"});
    let issue = json!({"id":"one"});
    let id = handler.stand_in_task_id(&config, &issue);
    handler.upsert_local_task(RuntimeTaskLink {
        local_task_id:id.clone(), status:"done".into(),
        runtime_handle:json!({"origin":{"type":"issue_dispatch","initiatedBy":"stand_in","standInId":"review","userId":7,"cloudProjectId":"project","projectStore":"cloud","loopItemId":"one","humanAssignmentId":"first"},"standInIssueWakeups":["first"]}),
        ..Default::default()
    });
    assert_eq!(handler.stand_in_task_id(&config, &issue), id);
    assert!(handler.stand_in_assignment_is_handled(
        &config,
        &id,
        &json!({"humanAssignmentId":"first"})
    ));
    assert!(!handler.stand_in_assignment_is_handled(
        &config,
        &id,
        &json!({"humanAssignmentId":"second"})
    ));
    assert_ne!(handler.stand_in_task_id(&config, &json!({"id":"two"})), id);
    for field in ["id", "userId", "projectId", "projectStore"] {
        let mut other = config.clone();
        other[field] = json!("other");
        assert_ne!(handler.stand_in_task_id(&other, &issue), id, "{field}");
    }
}

#[test]
fn a_reserved_legacy_conversation_survives_restart_before_native_task_creation() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("runtime.json");
    let store = RuntimeWorkStore::new(path.clone());
    let config = json!({"id":"review","userId":7,"projectId":"project","projectStore":"cloud"});
    let issue = json!({"id":"one"});
    let mut handler = issue_handler(root.path(), "mac");
    handler.store = store.clone();
    let identity = handler.stand_in_task_id(&config, &issue);
    store
        .bind_issue_conversation(&identity, "stand-in-old-assignment-review")
        .unwrap();
    assert!(store
        .bind_issue_conversation(&identity, "different-reservation")
        .is_err());
    handler.store = RuntimeWorkStore::new(path);
    assert_eq!(
        handler.stand_in_task_id(&config, &issue),
        "stand-in-old-assignment-review"
    );
    assert!(handler
        .local_task_link("stand-in-old-assignment-review")
        .is_none());
}

#[test]
fn mentions_and_assignments_respect_the_same_device_reservation_without_a_current_grant() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = issue_handler(root.path(), "mac");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
    let config = json!({"id":"review","userId":7,"projectId":"project","projectStore":"cloud"});
    let issue = json!({"id":"one"});
    let canonical = handler.stand_in_task_id(&config, &issue);
    for (task, grant) in [
        (canonical.as_str(), Value::Null),
        ("stand-in-old-grant-review", json!("old-grant")),
    ] {
        let rows = json!([{"task_id":task,"task_user_id":7,"device_id":"other-device","human_assignment_id":grant}]);
        assert!(!handler
            .use_stand_in_issue_reservation(&config, &issue, &rows)
            .unwrap());
    }
    let rows = json!([{"task_id":"stand-in-old-grant-review","task_user_id":7,"device_id":"mac","human_assignment_id":"old-grant"}]);
    assert!(handler
        .use_stand_in_issue_reservation(&config, &issue, &rows)
        .unwrap());
    assert_eq!(
        handler.stand_in_task_id(&config, &issue),
        "stand-in-old-grant-review"
    );
    let established = json!([
        {"task_id":"stand-in-old-grant-review","task_user_id":7,"device_id":"mac","human_assignment_id":"old-grant"},
        {"task_id":"another-legacy-thread","task_user_id":7,"device_id":"other-device","stand_in_conversation_id":canonical}
    ]);
    assert!(
        !handler
            .use_stand_in_issue_reservation(&config, &issue, &established)
            .unwrap(),
        "An established reservation takes precedence over an older local alias"
    );
}
