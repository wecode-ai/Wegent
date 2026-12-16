use super::*;

fn intent(role: &str, request: &str) -> Value {
    json!({"requestId":request,"roleId":role,"sourceDevice":"mac","targetDevice":"mac",
        "sourceTaskId":"lead","title":role,"message":"original",
        "roleDelegation":{"ancestors":["lead"],"root":"root"}})
}

#[test]
fn prepared_issue_continuation_waits_and_releases_one_admitted_attempt() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let mut target = intent("test", "initial");
    target["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":"root"});
    let mut trigger = intent("dev", "build");
    trigger["roleDelegation"]["root"] = json!("build-root");
    trigger["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":"build-root"});
    for (id, root, request) in [("test", "root", &target), ("build", "build-root", &trigger)] {
        store
            .reserve_stand_in_role_request(id, 7, root, request, 16)
            .unwrap();
        if id == "test" {
            store
                .record_stand_in_role_task_address(id, 7, 0, "mac")
                .unwrap();
        }
    }
    target["followupRequestId"] = json!("test-after-build");
    target["message"] = json!("Run the originally planned test");
    let plan = json!({"scope":{"userId":7,"deviceId":"mac","runtimeTaskId":"lead","humanAssignmentId":"assignment"},
        "triggerTaskId":"build","triggerRoot":"build-root","triggerAttempt":0});
    target["preparedCoordination"] = plan.clone();
    let (reserved, repeated) = store
        .continue_stand_in_role_request("test", 7, "build-root", &target, Some(0))
        .unwrap();
    assert!(!repeated);
    assert_eq!(reserved["attempt"].as_u64().unwrap_or(0), 0);
    assert_eq!(reserved["intent"]["message"], "original");
    assert!(store
        .replayed_stand_in_role_followup("test", 7, "build-root", &target)
        .unwrap()
        .is_some());
    assert!(reserved["taskAddress"].is_object());
    assert!(reserved["pendingPreparedCoordination"].is_object());
    assert_eq!(
        store.stand_in_role_request("build", 7).unwrap().unwrap()["preparedTargets"],
        json!([{"taskId":"test","attempt":1,"triggerAttempt":0}])
    );
    assert!(store
        .record_stand_in_role_task_address("test", 7, 1, "mac")
        .is_err());
    assert!(!store.retry_stand_in_role_request("test", 7, 1).unwrap());
    assert!(store
        .pending_stand_in_role_dependencies("mac")
        .unwrap()
        .is_empty());
    let mut activation = plan;
    activation["receipt"] = json!("verified-result");
    activation["evidence"] =
        json!({"taskId":"build","attempt":0,"status":"done","conclusion":"Build finished"});
    assert!(store
        .activate_prepared_role_task("test", 7, 1, &activation)
        .is_err());
    store
        .record_stand_in_role_task_address("build", 7, 0, "mac")
        .unwrap();
    let mut unrelated = activation.clone();
    unrelated["scope"]["humanAssignmentId"] = json!("other-assignment");
    assert!(store
        .activate_prepared_role_task("test", 7, 1, &unrelated)
        .is_err());
    assert!(store
        .activate_prepared_role_task("test", 7, 0, &activation)
        .is_err());
    assert!(store
        .pending_stand_in_role_dependencies("mac")
        .unwrap()
        .is_empty());
    let (released, repeated) = store
        .activate_prepared_role_task("test", 7, 1, &activation)
        .unwrap();
    assert!(!repeated);
    assert_eq!(
        released["intent"]["message"],
        "Run the originally planned test"
    );
    assert_eq!(
        released["dependencyEvidence"],
        json!([activation["evidence"]])
    );
    assert_eq!(
        store
            .activate_prepared_role_task("test", 7, 1, &activation)
            .unwrap(),
        (released, true)
    );
    assert_eq!(
        store.stand_in_role_request("build", 7).unwrap().unwrap()["preparedTargets"],
        json!([{"taskId":"test","attempt":1,"triggerAttempt":0}])
    );
    assert_eq!(
        store
            .pending_stand_in_role_dependencies("mac")
            .unwrap()
            .len(),
        1
    );
    activation["receipt"] = json!("different-result");
    assert!(store
        .activate_prepared_role_task("test", 7, 1, &activation)
        .is_err());

    let mut second = intent("test", "second-initial");
    second["issueDelegationGrant"] = target["issueDelegationGrant"].clone();
    store
        .reserve_stand_in_role_request("second", 7, "root", &second, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("second", 7, 0, "mac")
        .unwrap();
    second["followupRequestId"] = json!("second-prepared");
    second["preparedCoordination"] = target["preparedCoordination"].clone();
    store
        .continue_stand_in_role_request("second", 7, "build-root", &second, Some(0))
        .unwrap();
    store
        .request_stand_in_role_cancellation(7, "mac", "lead", "build-root", None)
        .unwrap();
    assert_eq!(
        store.stand_in_role_request("second", 7).unwrap().unwrap()["pendingPreparedCoordination"],
        Value::Null
    );
    activation["receipt"] = json!("verified-result");
    assert!(store
        .activate_prepared_role_task("second", 7, 1, &activation)
        .is_err());
    let mut ordinary = second.clone();
    ordinary
        .as_object_mut()
        .unwrap()
        .remove("preparedCoordination");
    ordinary["followupRequestId"] = json!("ordinary-after-cancel");
    let (resumed, _) = store
        .continue_stand_in_role_request("second", 7, "root", &ordinary, Some(0))
        .unwrap();
    assert_eq!(resumed["attempt"], 1);
    // A replay of the discarded plan must not return the ordinary turn.
    assert!(matches!(
        store.replayed_stand_in_role_followup("second", 7, "root", &second),
        Err(TaskRuntimeError::VersionConflict)
    ));
}

#[test]
fn consumed_or_failed_trigger_discards_pending_action_without_changing_target() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let mut target = intent("test", "initial");
    target["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":"root"});
    store
        .reserve_stand_in_role_request("test", 7, "root", &target, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("test", 7, 0, "mac")
        .unwrap();
    let original = store.stand_in_role_request("test", 7).unwrap().unwrap();
    let mut trigger = intent("build", "build");
    trigger["roleDelegation"]["root"] = json!("build-root");
    trigger["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":"build-root"});
    trigger["sourceRoute"] = json!("mac-route");
    trigger["targetDevice"] = json!("remote");
    store
        .reserve_stand_in_role_request("build", 7, "build-root", &trigger, 16)
        .unwrap();
    target["followupRequestId"] = json!("optional-first");
    target["preparedCoordination"] = json!({"scope":{"userId":7,"deviceId":"mac","runtimeTaskId":"lead","humanAssignmentId":"assignment"},"triggerTaskId":"build","triggerRoot":"build-root","triggerAttempt":0});
    store
        .continue_stand_in_role_request("test", 7, "build-root", &target, Some(0))
        .unwrap();
    store
        .record_stand_in_role_route_failure("build", 7, 0, "role_unavailable", false)
        .unwrap();
    assert_eq!(
        store.stand_in_role_request("test", 7).unwrap().unwrap(),
        original
    );
    assert!(store.retry_stand_in_role_request("build", 7, 0).unwrap());
    target["followupRequestId"] = json!("optional-second");
    target["preparedCoordination"]["triggerAttempt"] = json!(1);
    store
        .continue_stand_in_role_request("test", 7, "build-root", &target, Some(0))
        .unwrap();
    store
        .record_stand_in_role_task_address("build", 7, 1, "remote")
        .unwrap();
    // A delayed result for attempt zero must not clear the plan for attempt one.
    store
        .mark_stand_in_role_result_consumed(7, "mac", "lead", Some("build"), "old-result", Some(0))
        .unwrap();
    assert!(store.stand_in_role_request("test", 7).unwrap().unwrap()
        ["pendingPreparedCoordination"]
        .is_object());
    store
        .mark_stand_in_role_result_consumed(
            7,
            "mac",
            "lead",
            Some("build"),
            "stand-in-role-result:other",
            None,
        )
        .unwrap();
    store
        .record_remote_stand_in_role_result("build", 7, 1, "done", Some("current-result"))
        .unwrap();
    assert!(store.stand_in_role_request("test", 7).unwrap().unwrap()
        ["pendingPreparedCoordination"]
        .is_object());
    store
        .mark_stand_in_role_result_consumed(7, "mac", "lead", Some("build"), "current-result", None)
        .unwrap();
    assert_eq!(
        store.stand_in_role_request("test", 7).unwrap().unwrap(),
        original
    );
    // A different owner request can have observed the trigger before settlement.
    target["followupRequestId"] = json!("late-plan");
    assert!(matches!(
        store.continue_stand_in_role_request("test", 7, "build-root", &target, Some(0)),
        Err(TaskRuntimeError::VersionConflict)
    ));
    assert_eq!(
        store.stand_in_role_request("test", 7).unwrap().unwrap(),
        original
    );
    assert_eq!(
        store.stand_in_role_request("build", 7).unwrap().unwrap()["preparedTargets"],
        json!([])
    );
    // Settlement of the previous attempt must not prevent new work.
    trigger["followupRequestId"] = json!("owner-rework");
    store
        .continue_stand_in_role_request("build", 7, "build-root", &trigger, Some(1))
        .unwrap();
    target["preparedCoordination"]["triggerAttempt"] = json!(2);
    target["followupRequestId"] = json!("new-plan");
    let (prepared, replayed) = store
        .continue_stand_in_role_request("test", 7, "build-root", &target, Some(0))
        .unwrap();
    assert!(!replayed);
    assert!(prepared["pendingPreparedCoordination"].is_object());
    store
        .record_stand_in_role_task_address("build", 7, 2, "remote")
        .unwrap();
    let early = "stand-in-role-result:early";
    store
        .mark_stand_in_role_result_consumed(7, "mac", "lead", Some("build"), early, None)
        .unwrap();
    assert!(store.stand_in_role_request("test", 7).unwrap().unwrap()
        ["pendingPreparedCoordination"]
        .is_object());
    store
        .record_remote_stand_in_role_result("build", 7, 2, "done", Some(early))
        .unwrap();
    let settled = store.stand_in_role_request("build", 7).unwrap().unwrap();
    assert_eq!(settled["resultConsumedAttempt"], 2);
    assert_eq!(settled["preparedTargets"], json!([]));
    assert_eq!(
        store.stand_in_role_request("test", 7).unwrap().unwrap(),
        original
    );
    target
        .as_object_mut()
        .unwrap()
        .remove("preparedCoordination");
    target["followupRequestId"] = json!("ordinary");
    assert_eq!(
        store
            .continue_stand_in_role_request("test", 7, "root", &target, Some(0))
            .unwrap()
            .0["attempt"],
        1
    );
}

#[test]
fn discarding_prepared_continuations_releases_trigger_capacity() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    for source in ["build", "replacement"] {
        let mut trigger = intent("dev", source);
        trigger["roleDelegation"]["root"] = json!(source);
        trigger["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":source});
        store
            .reserve_stand_in_role_request(source, 7, source, &trigger, 16)
            .unwrap();
        store
            .record_stand_in_role_task_address(source, 7, 0, "mac")
            .unwrap();
    }
    let plan = json!({"scope":{"userId":7,"deviceId":"mac","runtimeTaskId":"lead","humanAssignmentId":"assignment"},
        "triggerTaskId":"build","triggerRoot":"build","triggerAttempt":0});
    let mut requests = Vec::new();
    for index in 0..17 {
        let id = format!("target-{index}");
        let mut target = intent("test", &id);
        target["roleDelegation"]["root"] = json!(id);
        target["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":id});
        target["sourceRoute"] = json!("mac-route");
        target["targetDevice"] = json!("remote");
        store
            .reserve_stand_in_role_request(&id, 7, &id, &target, 16)
            .unwrap();
        store
            .record_stand_in_role_task_address(&id, 7, 0, "remote")
            .unwrap();
        store
            .record_remote_stand_in_role_result(&id, 7, 0, "done", Some("old-result"))
            .unwrap();
        target["followupRequestId"] = json!(format!("{id}-prepared"));
        target["preparedCoordination"] = plan.clone();
        let result = store.continue_stand_in_role_request(&id, 7, "build", &target, Some(0));
        assert_eq!(result.is_ok(), index < 16);
        requests.push(target);
    }
    let count = |source: &str| {
        store.stand_in_role_request(source, 7).unwrap().unwrap()["preparedTargets"]
            .as_array()
            .unwrap()
            .len()
    };
    assert_eq!(count("build"), 16);

    let mut completed = store.stand_in_role_request("target-0", 7).unwrap().unwrap();
    completed
        .as_object_mut()
        .unwrap()
        .remove("pendingPreparedCoordination");
    assert!(store
        .request_stand_in_role_cancellation(7, "mac", "lead", "target-0", Some("target-0"))
        .unwrap()
        .is_empty());
    assert_eq!(
        store.stand_in_role_request("target-0", 7).unwrap().unwrap(),
        completed
    );
    assert_eq!(count("build"), 15);
    let mut activation = plan.clone();
    activation["receipt"] = json!("build-result");
    activation["evidence"] = json!({"taskId":"build","attempt":0,"status":"done"});
    assert!(store
        .activate_prepared_role_task("target-0", 7, 1, &activation)
        .is_err());

    let mut ordinary = requests[1].clone();
    ordinary
        .as_object_mut()
        .unwrap()
        .remove("preparedCoordination");
    ordinary["followupRequestId"] = json!("ordinary");
    assert_eq!(
        store
            .continue_stand_in_role_request("target-1", 7, "target-1", &ordinary, Some(0))
            .unwrap()
            .0["attempt"],
        1
    );
    assert_eq!(count("build"), 14);

    let mut replacement = requests[2].clone();
    replacement["followupRequestId"] = json!("replacement-prepared");
    replacement["preparedCoordination"]["triggerTaskId"] = json!("replacement");
    replacement["preparedCoordination"]["triggerRoot"] = json!("replacement");
    let mut invalid = replacement.clone();
    invalid["preparedCoordination"]["triggerAttempt"] = json!(1);
    assert!(store
        .continue_stand_in_role_request("target-2", 7, "replacement", &invalid, Some(0))
        .is_err());
    assert_eq!(count("build"), 14);
    assert_eq!(
        store.stand_in_role_request("target-2", 7).unwrap().unwrap()["pendingPreparedCoordination"]
            ["intent"]["preparedCoordination"],
        plan
    );
    store
        .continue_stand_in_role_request("target-2", 7, "replacement", &replacement, Some(0))
        .unwrap();
    assert_eq!(count("build"), 13);
    assert_eq!(count("replacement"), 1);
    assert!(store
        .activate_prepared_role_task("target-2", 7, 1, &activation)
        .is_err());
    store
        .continue_stand_in_role_request("target-16", 7, "build", &requests[16], Some(0))
        .unwrap();
    assert_eq!(count("build"), 14);
}

#[test]
fn legacy_creation_and_followups_share_the_same_scoped_request_ids_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite");
    let store = LocalTaskStore::open(&path).unwrap();
    let original = intent("author", "first");
    // Persist exactly the record an older runtime would have produced.
    let row = json!({"userId":7,"root":"root","intent":original,
        "taskAddress":{"deviceId":"mac","taskId":"A"}});
    store
        .connection()
        .unwrap()
        .execute(
            "INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at)
         VALUES ('A','stand_in_role_request',?1,?2,?2)",
            params![row.to_string(), now()],
        )
        .unwrap();
    let mut followup = original.clone();
    followup["followupRequestId"] = json!("rework");
    followup["followupSourcePolicy"] = json!(true);
    followup["requestBrief"] = json!("apply review");
    followup["message"] = json!("Team duty: design\n\napply review");
    let (accepted, replayed) = store
        .continue_stand_in_role_request("A", 7, "root", &followup, Some(0))
        .unwrap();
    assert!(!replayed);
    assert_eq!(accepted["attempt"], 1);
    assert_eq!(accepted["intent"]["requestId"], "first");
    assert_eq!(accepted["intent"]["message"], followup["message"]);
    assert!(accepted["taskAddress"].is_null());
    drop(store);

    let store = LocalTaskStore::open(path).unwrap();
    assert_eq!(
        store.stand_in_role_request("A", 7).unwrap().unwrap()["intent"]["followupSourcePolicy"],
        true
    );
    let mut newer_duty = followup.clone();
    newer_duty["message"] = json!("Team duty: testing\n\napply review");
    assert!(
        store
            .continue_stand_in_role_request("A", 7, "root", &newer_duty, None)
            .unwrap()
            .1
    );
    assert_eq!(
        store
            .reserve_stand_in_role_request("A", 7, "root", &original, 16)
            .unwrap()["alreadyAccepted"],
        true
    );
    let mut other = original.clone();
    other["title"] = json!("a different title");
    assert!(matches!(
        store.reserve_stand_in_role_request("A", 7, "root", &other, 16),
        Err(TaskRuntimeError::VersionConflict)
    ));
    other["requestId"] = json!("rework");
    assert!(matches!(
        store.reserve_stand_in_role_request("B", 7, "root", &other, 16),
        Err(TaskRuntimeError::VersionConflict)
    ));
    newer_duty["followupRequestId"] = json!("third");
    assert!(matches!(
        store.continue_stand_in_role_request("A", 7, "root", &newer_duty, Some(0)),
        Err(TaskRuntimeError::VersionConflict)
    ));
    assert_eq!(
        store.stand_in_role_request("A", 7).unwrap().unwrap()["attempt"],
        1
    );
    store
        .record_stand_in_role_task_address("A", 7, 1, "mac")
        .unwrap();
    newer_duty
        .as_object_mut()
        .unwrap()
        .remove("followupSourcePolicy");
    let (owner_followup, _) = store
        .continue_stand_in_role_request("A", 7, "root", &newer_duty, Some(1))
        .unwrap();
    assert!(owner_followup["intent"]
        .get("followupSourcePolicy")
        .is_none());
}

#[test]
fn cancelling_parent_rejects_followup_of_previously_settled_child() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let parent = intent("manager", "manager");
    store
        .reserve_stand_in_role_request("parent", 7, "root", &parent, 16)
        .unwrap();
    let mut child = intent("writer", "draft");
    child["sourceTaskId"] = json!("parent");
    child["roleDelegation"]["ancestors"] = json!(["lead", "parent"]);
    child["targetDevice"] = json!("cloud");
    child["sourceRoute"] = json!("mac-route");
    store
        .reserve_stand_in_role_request("child", 7, "root", &child, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("child", 7, 0, "cloud")
        .unwrap();
    store
        .record_remote_stand_in_role_result("child", 7, 0, "done", Some("done"))
        .unwrap();
    assert_eq!(
        store
            .request_stand_in_role_cancellation(7, "mac", "lead", "root", Some("parent"))
            .unwrap(),
        ["parent"]
    );
    child["followupRequestId"] = json!("revise");
    assert!(matches!(
        store.continue_stand_in_role_request("child", 7, "root", &child, Some(0)),
        Err(TaskRuntimeError::StandInRoleRequestCancelled)
    ));
}

#[test]
fn later_message_shares_receipts_and_honors_cancellation_in_both_groups() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let mut author = intent("writer", "draft");
    store
        .reserve_stand_in_role_request("A", 7, "root", &author, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("A", 7, 0, "mac")
        .unwrap();
    let mut other = intent("writer", "independent");
    other["roleDelegation"]["root"] = json!("later");
    store
        .reserve_stand_in_role_request("B", 7, "later", &other, 16)
        .unwrap();

    // A create in the later message already owns this request ID.
    author["followupRequestId"] = json!("independent");
    assert!(matches!(
        store.continue_stand_in_role_request("A", 7, "later", &author, Some(0)),
        Err(TaskRuntimeError::VersionConflict)
    ));
    author["followupRequestId"] = json!("revise");
    let (row, replay) = store
        .continue_stand_in_role_request("A", 7, "later", &author, Some(0))
        .unwrap();
    assert!(!replay);
    assert_eq!(row["root"], "root");
    assert_eq!(row["attempt"], 1);

    // A matching replay from another message binds its ID there as well.
    for root in ["root", "later", "third"] {
        let replay = store
            .replayed_stand_in_role_followup("A", 7, root, &author)
            .unwrap()
            .unwrap();
        assert_eq!(replay["attempt"], 1);
        other["requestId"] = json!("revise");
        other["roleDelegation"]["root"] = json!(root);
        assert!(matches!(
            store.reserve_stand_in_role_request("C", 7, root, &other, 16),
            Err(TaskRuntimeError::VersionConflict)
        ));
    }

    store
        .record_stand_in_role_task_address("A", 7, 1, "mac")
        .unwrap();
    assert_eq!(
        store
            .request_stand_in_role_cancellation(7, "mac", "lead", "later", None)
            .unwrap(),
        ["B"]
    );
    author["followupRequestId"] = json!("new-turn");
    assert!(matches!(
        store.continue_stand_in_role_request("A", 7, "later", &author, Some(1)),
        Err(TaskRuntimeError::StandInRoleRequestCancelled)
    ));
    assert_eq!(
        store
            .request_stand_in_role_cancellation(7, "mac", "lead", "root", Some("A"))
            .unwrap(),
        ["A"]
    );
    assert!(matches!(
        store.continue_stand_in_role_request("A", 7, "third", &author, Some(1)),
        Err(TaskRuntimeError::StandInRoleRequestCancelled)
    ));
}

#[test]
fn failed_dispatch_cannot_restore_an_unresolved_cycle_by_retrying() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let mut author = intent("dev", "first");
    store
        .reserve_stand_in_role_request("A", 7, "root", &author, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("A", 7, 0, "mac")
        .unwrap();
    let mut review = intent("review", "second");
    review["dependsOn"] = json!(["A"]);
    store
        .reserve_stand_in_role_request("B", 7, "root", &review, 16)
        .unwrap();
    store
        .record_stand_in_role_route_failure("B", 7, 0, "role_unavailable", false)
        .unwrap();
    author["followupRequestId"] = json!("third");
    author["dependsOn"] = json!(["B"]);
    store
        .continue_stand_in_role_request("A", 7, "root", &author, Some(0))
        .unwrap();
    assert!(matches!(
        store.retry_stand_in_role_request("B", 7, 0),
        Err(TaskRuntimeError::StandInRoleDependencyInvalid)
    ));
    assert_eq!(
        store.stand_in_role_request("B", 7).unwrap().unwrap()["terminalError"],
        "role_unavailable"
    );
}

#[test]
fn completed_dependencies_allow_rework_but_unresolved_cycles_do_not() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let first = intent("dev", "r1");
    store
        .reserve_stand_in_role_request("A", 7, "root", &first, 16)
        .unwrap();
    let mut review = intent("review", "r2");
    review["dependsOn"] = json!(["A"]);
    let reviewer = store
        .reserve_stand_in_role_request("B", 7, "root", &review, 16)
        .unwrap();
    assert_eq!(reviewer["dependencyBounds"], json!({"A":0}));
    store
        .record_stand_in_role_task_address("A", 7, 0, "mac")
        .unwrap();
    let mut rework = first;
    rework["followupRequestId"] = json!("r3");
    rework["dependsOn"] = json!(["B"]);
    assert!(matches!(
        store.continue_stand_in_role_request("A", 7, "root", &rework, Some(0)),
        Err(TaskRuntimeError::StandInRoleDependencyInvalid)
    ));
    assert!(store
        .record_stand_in_role_dependency_state("B", 7, 0, "ready", Some(&json!([{"taskId":"A"}])))
        .unwrap());
    store
        .record_stand_in_role_task_address("B", 7, 0, "mac")
        .unwrap();
    let (resumed, _) = store
        .continue_stand_in_role_request("A", 7, "root", &rework, Some(0))
        .unwrap();
    assert_eq!(resumed["dependencyBounds"], json!({"B":0}));
    review["followupRequestId"] = json!("r4");
    assert!(matches!(
        store.continue_stand_in_role_request("B", 7, "root", &review, Some(0)),
        Err(TaskRuntimeError::StandInRoleDependencyInvalid)
    ));
    store
        .record_stand_in_role_dependency_state("A", 7, 1, "ready", Some(&json!([{"taskId":"B"}])))
        .unwrap();
    store
        .record_stand_in_role_task_address("A", 7, 1, "mac")
        .unwrap();
    let (second_review, _) = store
        .continue_stand_in_role_request("B", 7, "root", &review, Some(0))
        .unwrap();
    assert_eq!(second_review["dependencyBounds"], json!({"A":1}));
}

#[test]
fn repository_selection_participates_in_replay_fingerprint_and_clears_on_followup() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let mut initial = intent("dev", "req-repos-1");
    initial["repositories"] = json!([
        {"path": "/tmp/example-a", "branch": "develop"},
        {"path": "/tmp/example-b", "branch": "main"}
    ]);
    store
        .reserve_stand_in_role_request("T1", 7, "root", &initial, 16)
        .unwrap();

    // Exact replay succeeds.
    let replayed = store
        .reserve_stand_in_role_request("T1", 7, "root", &initial, 16)
        .unwrap();
    assert_eq!(replayed["alreadyAccepted"], true);

    // Reordered repositories with same requestId must conflict.
    let mut reordered = initial.clone();
    reordered["repositories"] = json!([
        {"path": "/tmp/example-b", "branch": "main"},
        {"path": "/tmp/example-a", "branch": "develop"}
    ]);
    assert!(matches!(
        store.reserve_stand_in_role_request("T1", 7, "root", &reordered, 16),
        Err(TaskRuntimeError::VersionConflict)
    ));

    // Follow-up without repositories clears the stored initial repositories selection.
    store
        .record_stand_in_role_task_address("T1", 7, 0, "mac")
        .unwrap();
    let mut followup = initial.clone();
    followup.as_object_mut().unwrap().remove("repositories");
    followup["followupRequestId"] = json!("req-repos-2");
    followup["message"] = json!("Continue work");
    let (continued, replayed) = store
        .continue_stand_in_role_request("T1", 7, "root", &followup, Some(0))
        .unwrap();
    assert!(!replayed);
    assert!(continued["intent"].get("repositories").is_none());
}

#[test]
fn prepared_coordination_rejects_triggers_from_a_prior_assignment_scope() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let scope = |assignment: &str| {
        json!({"userId":7,"deviceId":"mac","runtimeTaskId":"lead","projectStore":"cloud",
            "cloudProjectId":"project","loopItemId":"issue","standInId":"default",
            "humanAssignmentId":assignment})
    };
    let binding = |id: &str, assignment: &str| json!({"scope":scope(assignment),"taskId":id,"operations":["status","continue"]});

    let mut target = intent("test", "target-v2");
    target["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":"root",
        "coordination":binding("test", "assignment-2")});
    store
        .reserve_stand_in_role_request("test", 7, "root", &target, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("test", 7, 0, "mac")
        .unwrap();

    let mut prior_trigger = intent("dev", "build-v1");
    prior_trigger["roleDelegation"]["root"] = json!("build-v1-root");
    prior_trigger["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead",
        "root":"build-v1-root","coordination":binding("old-build", "assignment-1")});
    store
        .reserve_stand_in_role_request("old-build", 7, "build-v1-root", &prior_trigger, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("old-build", 7, 0, "mac")
        .unwrap();

    let mut unbound_trigger = intent("dev", "build-unbound");
    unbound_trigger["roleDelegation"]["root"] = json!("build-unbound-root");
    unbound_trigger["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead",
        "root":"build-unbound-root","coordination":Value::Null});
    store
        .reserve_stand_in_role_request(
            "unbound-build",
            7,
            "build-unbound-root",
            &unbound_trigger,
            16,
        )
        .unwrap();
    store
        .record_stand_in_role_task_address("unbound-build", 7, 0, "mac")
        .unwrap();

    for (trigger_id, trigger_root, request_id) in [
        ("old-build", "build-v1-root", "prepare-from-old"),
        (
            "unbound-build",
            "build-unbound-root",
            "prepare-from-unbound",
        ),
    ] {
        let mut prepare = target.clone();
        prepare["followupRequestId"] = json!(request_id);
        prepare["preparedCoordination"] = json!({
            "scope": scope("assignment-2"),
            "triggerTaskId": trigger_id,
            "triggerRoot": trigger_root,
            "triggerAttempt": 0,
        });
        assert!(matches!(
            store.continue_stand_in_role_request("test", 7, trigger_root, &prepare, Some(0)),
            Err(TaskRuntimeError::VersionConflict)
        ));
    }

    // Even if a stale plan existed in storage, activation rejects a trigger from an earlier scope.
    let plan = json!({
        "scope": scope("assignment-2"),
        "triggerTaskId": "old-build",
        "triggerRoot": "build-v1-root",
        "triggerAttempt": 0,
    });
    let mut pending_intent = target.clone();
    pending_intent["followupRequestId"] = json!("forged-after-old");
    pending_intent["preparedCoordination"] = plan.clone();
    let mut saved_target = store.stand_in_role_request("test", 7).unwrap().unwrap();
    saved_target["pendingPreparedCoordination"] =
        json!({"baseAttempt":0,"requestRoot":"build-v1-root","intent":pending_intent});
    store
        .connection()
        .unwrap()
        .execute(
            "UPDATE loop_items SET metadata=?2 WHERE id='test'",
            params!["test", saved_target.to_string()],
        )
        .unwrap();
    let mut activation = plan;
    activation["receipt"] = json!("old-build-result");
    activation["evidence"] =
        json!({"taskId":"old-build","attempt":0,"status":"done","conclusion":"Stale"});
    assert!(matches!(
        store.activate_prepared_role_task("test", 7, 1, &activation),
        Err(TaskRuntimeError::VersionConflict)
    ));
}

#[test]
fn replaying_stopped_coordinated_result_attempt_fails_closed() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let scope = json!({
        "userId": 7, "deviceId": "mac", "runtimeTaskId": "lead",
        "projectStore": "cloud", "cloudProjectId": "project", "loopItemId": "issue-1",
        "standInId": "default", "humanAssignmentId": "assignment-1",
    });
    let binding =
        |id: &str| json!({"scope": scope, "taskId": id, "operations": ["status", "continue"]});
    let mut trigger = intent("dev", "build-0");
    trigger["roleDelegation"] = json!({"ancestors":["lead"],"root":"build-root","rootDevice":"mac","roles":["default","dev"]});
    trigger["issueDelegationGrant"] =
        json!({"userId":7,"rootTaskId":"lead","root":"build-root","coordination":binding("build")});
    store
        .reserve_stand_in_role_request("build", 7, "build-root", &trigger, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("build", 7, 0, "mac")
        .unwrap();

    let mut target = intent("tester", "test-0");
    target["roleDelegation"] = json!({"ancestors":["lead"],"root":"test-root","rootDevice":"mac","roles":["default","tester"]});
    target["issueDelegationGrant"] =
        json!({"userId":7,"rootTaskId":"lead","root":"test-root","coordination":binding("test")});
    store
        .reserve_stand_in_role_request("test", 7, "test-root", &target, 16)
        .unwrap();
    store
        .record_stand_in_role_task_address("test", 7, 0, "mac")
        .unwrap();

    let authority = json!({
        "scope": scope, "operations": ["status", "continue"],
        "command": "owner-dispatch", "historyThrough": "2099-01-01T00:00:00Z",
    });
    let action = json!({
        "scope": scope, "triggerTaskId": "build", "triggerRoot": "build-root",
        "triggerAttempt": 0, "receipt": "build-receipt-0",
    });
    let mut coordinated = target.clone();
    coordinated["followupRequestId"] = json!("retest-1");
    let first = store
        .continue_issue_role_from_result("test", 7, &coordinated, &authority, &action, Some(0))
        .unwrap();
    assert_eq!(first["attempt"], 1);
    store
        .record_stand_in_role_task_address("test", 7, 1, "mac")
        .unwrap();

    // Stop completed coordinated attempt 1 (writes stop marker while preserving outcome),
    // then advance the task with an ordinary owner follow-up to attempt 2.
    let stopped = store
        .request_stand_in_role_cancellation_with_completion(
            7,
            "mac",
            "lead",
            "test-root",
            Some("test"),
            Some(1),
        )
        .unwrap();
    assert!(stopped.is_empty());
    let mut owner_next = target.clone();
    owner_next["followupRequestId"] = json!("owner-2");
    let (advanced, _) = store
        .continue_stand_in_role_request("test", 7, "owner-root", &owner_next, Some(1))
        .unwrap();
    assert_eq!(advanced["attempt"], 2);

    // Replaying the old result must fail closed because its admitted attempt 1 was stopped.
    assert!(matches!(
        store.continue_issue_role_from_result("test", 7, &coordinated, &authority, &action, None),
        Err(TaskRuntimeError::VersionConflict)
    ));
}
