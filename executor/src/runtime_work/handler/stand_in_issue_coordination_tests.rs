use super::*;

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
    // A continuation cannot be used as proof for a new dispatch or a permission lookup.
    let mut continuation = request.clone();
    continuation["ownerContinuation"] = json!(true);
    let proof = handler
        .verify_remote_role_task(&continuation)
        .await
        .unwrap();
    assert_eq!(proof, json!({"ownerContinuationVerified":true}));
    continuation["resolveTaskPermissions"] = json!(true);
    assert!(handler
        .verify_remote_role_task(&continuation)
        .await
        .is_err());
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
    // Directory access alone does not attest to an assignment wake or an owner turn.
    let ci_request = json!({"roleId":"specialist","requestId":"wait","title":"Check CI","message":"Watch",
        "ciChangeRequest":"https://git.example/group/project/-/merge_requests/1"});
    assert_eq!(
        handler
            .role_delegation_operation(&identity, "delegate_role_task", &ci_request, Some("turn"))
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    // A real assignment wake carries coordination authority even when another
    // person assigned the Issue. That must not grant a new Git target.
    let wake = super::stand_in_execution::assignment_wake_command(
        "issue-chat",
        &origin["humanAssignmentId"],
    );
    let mut automatic: ExecutionRequest = serde_json::from_value(json!({
        "task_id":"issue-chat", "user_id":7, "origin":origin,
        "standInAutomatic":true, "runtime_command_id":wake,
    }))
    .unwrap();
    handler
        .stamp_stand_in_owner_request("issue-chat", &mut automatic, false, true)
        .unwrap();
    assert_eq!(
        automatic.extra[super::stand_in_proposal_continuations::ISSUE_COORDINATION_COMMAND],
        wake
    );
    handler.store.update_task("issue-chat", |link| {
        super::store_runtime_execution_request(&mut link.runtime_handle, &automatic);
    });
    let listed = handler
        .role_delegation_operation(&identity, "list_delegate_roles", &json!({}), Some(&wake))
        .await
        .unwrap();
    assert_eq!(listed["roles"][0]["id"], "specialist");
    assert_eq!(
        handler
            .role_delegation_operation(&identity, "delegate_role_task", &ci_request, Some(&wake))
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
    // Disabled roles cannot be delegated.
    assert!(handler
        .role_delegation_operation(
            &identity,
            "delegate_role_task",
            &json!({"roleId":"paused-specialist","requestId":"bad","title":"Fix","message":"Work"}),
            Some(&wake),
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
    assert_eq!(
        handler
            .role_delegation_operation(
                &child,
                "delegate_role_task",
                &ci_request,
                Some("child-turn")
            )
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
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
