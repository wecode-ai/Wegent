use super::*;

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

pub(super) fn bound_specialist(
    handler: &RuntimeWorkRpcHandler,
    store: &LocalTaskStore,
) -> SpawnTurnRequest {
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
    SpawnTurnRequest::new("test".into(), "codex".into(), ExecutionRequest::default())
}

pub(super) fn owner_message(turn: &SpawnTurnRequest) -> SpawnTurnRequest {
    let mut owner = turn.clone();
    let source = super::super::stand_in_task_permissions::StandInPermissionAdmission::Message {
        owner: Some(super::super::tasks::OwnerMessage::Direct { desktop: true }),
        control_target_scope: None,
        reply: false,
        role_attempt: false,
        role_result: false,
    }
    .permission_source(&owner);
    owner.request.extra.insert(
        "useSavedStandInTaskPermissions".into(),
        source.queued_value().unwrap(),
    );
    owner
}

#[tokio::test]
async fn reassignment_during_launch_wait_invalidates_the_verified_issue() {
    let root = tempfile::tempdir().unwrap();
    let (handler, store, mut origin, mut settings) = paused_issue_fixture(root.path());
    settings["roles"][0]["enabled"] = json!(true);
    settings["roles"][0]["collaboration"]["policy"]["automatic"] = json!(true);
    let mut specialist = crate::test_env::stand_in_role("mac");
    specialist["id"] = json!("tester");
    specialist["name"] = json!("Tester");
    specialist["enabled"] = json!(true);
    settings["roles"].as_array_mut().unwrap().push(specialist);
    let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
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
    let turn = bound_specialist(&handler, &store);
    handler.verify_saved_issue_role_launch(&turn).await.unwrap();
    handler
        .verify_saved_issue_role_for_ci("test")
        .await
        .unwrap();
    let gate = handler.task_send_gate("test");
    let guard = gate.lock().await;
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

    assert!(handler
        .verify_saved_issue_role_for_ci("test")
        .await
        .is_err());

    // The owner can still use the exact bound task after reassignment and intake pause.
    settings["roles"][0]["collaboration"]["policy"]["automatic"] = json!(false);
    settings["roles"][0]["collaboration"]["enabled"] = json!(false);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let owner = owner_message(&turn);
    let proof = handler
        .verify_saved_issue_role_launch(&owner)
        .await
        .unwrap();
    handler
        .saved_issue_role_launch_still_current("test", Some(0), &proof)
        .unwrap();
    let mut automatic = owner.clone();
    automatic
        .request
        .extra
        .insert("standInAutomatic".into(), json!(true));
    assert!(handler
        .verify_saved_issue_role_launch(&automatic)
        .await
        .is_err());
    handler.store.update_task("issue-chat", |link| {
        link.runtime_handle["origin"]["deviceId"] = json!("another-device");
    });
    assert!(handler
        .verify_saved_issue_role_launch(&owner)
        .await
        .is_err());
}
