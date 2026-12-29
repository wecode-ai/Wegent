use super::*;

fn turn(id: &str, origin: Value) -> SpawnTurnRequest {
    SpawnTurnRequest {
        claude_edit: None,
        scoped_followup: None,
        platform_command: None,
        task_kind: None,
        local_task_id: id.into(),
        runtime: "codex".into(),
        request: ExecutionRequest {
            extra: Map::from_iter([("origin".into(), origin)]),
            ..Default::default()
        },
        send_payload: None,
        direct_thread_id: None,
        fork_thread_id: None,
        fork_thread_path: None,
        resume_thread_id: None,
        initial_thread_goal: None,
    }
}

#[test]
fn queue_index_preserves_local_position_and_first_issue_visibility() {
    let mut private_platform_turn = turn("issue", Value::Null);
    private_platform_turn.platform_command = Some("external".into());
    private_platform_turn
        .request
        .extra
        .insert("conversationContext".into(), json!("private_discussion"));
    let mut scheduler = RuntimeTurnScheduler::new(
        RuntimeSettings::uniform(1),
        VecDeque::from([
            private_platform_turn,
            turn("other", Value::Null),
            turn("issue", Value::Null),
            turn("issue", Value::Null),
        ]),
    );

    assert_eq!(scheduler.queued_position("issue"), Some(2));
    assert_eq!(scheduler.queued_turns.first_private("issue"), Some(true));
    let positions = scheduler
        .queued_turns
        .positions_for_tasks(["other", "absent"]);
    assert_eq!(positions, HashMap::from([("other".to_owned(), 1)]));

    let reordered = scheduler.reordered_queue("issue", 1).unwrap();
    scheduler.queued_turns.replace(reordered);
    assert_eq!(scheduler.queued_position("issue"), Some(0));
    assert_eq!(scheduler.queued_turns.first_private("issue"), Some(false));

    assert_eq!(
        scheduler.force_start("issue").unwrap().local_task_id,
        "issue"
    );
    assert_eq!(scheduler.queued_position("issue"), Some(2));
    assert_eq!(scheduler.queued_turns.first_private("issue"), Some(true));

    scheduler.queued_turns.retain_for_task("issue", |_| false);
    assert_eq!(scheduler.queued_position("issue"), None);
    assert_eq!(scheduler.queued_turns.first_private("issue"), None);
    assert_eq!(
        scheduler.queued_turns.positions_for_tasks(["other"])["other"],
        0
    );
}

#[test]
fn execution_owner_classifies_triggers_and_survives_queue_serialization() {
    for (origin, expected) in [
        (json!(null), RuntimeTaskKind::Personal),
        (
            json!({"type":"board_task","loopItemId":"human-issue"}),
            RuntimeTaskKind::Personal,
        ),
        (
            json!({"type":"stand_in_identity"}),
            RuntimeTaskKind::StandIn,
        ),
        (
            json!({"type":"stand_in_coordinator"}),
            RuntimeTaskKind::StandIn,
        ),
        (
            json!({"type":"stand_in_task","initiatedBy":"stand_in"}),
            RuntimeTaskKind::StandIn,
        ),
        (
            json!({"type":"stand_in_schedule","initiatedBy":"stand_in"}),
            RuntimeTaskKind::StandIn,
        ),
        (json!({"type":"connection_work"}), RuntimeTaskKind::StandIn),
        (json!({"type":"dingtalk_work"}), RuntimeTaskKind::StandIn),
        (
            json!({"type":"issue_dispatch","initiatedBy":"stand_in"}),
            RuntimeTaskKind::StandIn,
        ),
        (
            json!({"type":"project_coordinator"}),
            RuntimeTaskKind::Agent,
        ),
        (json!({"type":"project_automation"}), RuntimeTaskKind::Agent),
        (
            json!({"type":"issue_dispatch","dispatchRole":"executor"}),
            RuntimeTaskKind::Agent,
        ),
        (
            json!({"type":"issue_dispatch","dispatchRole":"manager"}),
            RuntimeTaskKind::Agent,
        ),
        (
            json!({"type":"board_task","executionId":"cloud-execution"}),
            RuntimeTaskKind::Agent,
        ),
        (
            json!({"type":"board_comment","executionId":"cloud-execution"}),
            RuntimeTaskKind::Agent,
        ),
    ] {
        let request = turn("task", origin);
        let restored: SpawnTurnRequest =
            serde_json::from_value(serde_json::to_value(&request).unwrap()).unwrap();
        assert_eq!(request.task_kind(), expected);
        assert_eq!(restored.task_kind(), expected);
        let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::new());
        let active = scheduler.enqueue_forced(request);
        let owner = active.reservation_owner().unwrap();
        scheduler.enqueue_queued(active);
        assert_eq!(scheduler.queued_turns[0].reservation_owner(), None);
        let resumed = scheduler.finish("task");
        assert_eq!(resumed.len(), 1);
        assert_ne!(resumed[0].reservation_owner(), Some(owner));
        assert_eq!(resumed[0].task_kind(), expected);
    }
}

#[test]
fn saturated_category_does_not_block_other_categories_or_their_queues() {
    let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::new());
    for (kind, origin) in [
        (RuntimeTaskKind::Personal, json!(null)),
        (
            RuntimeTaskKind::StandIn,
            json!({"type":"stand_in_identity"}),
        ),
        (RuntimeTaskKind::Agent, json!({"type":"project_automation"})),
    ] {
        let first = format!("{kind:?}-1");
        let second = format!("{kind:?}-2");
        assert!(scheduler.enqueue(turn(&first, origin.clone())).is_some());
        assert!(scheduler.enqueue(turn(&second, origin)).is_none());
        assert_eq!(scheduler.active(kind), 1);
        assert_eq!(scheduler.available(kind), 0);
    }
    let ready = scheduler.finish("StandIn-1");
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].local_task_id, "StandIn-2");
    assert_eq!(scheduler.queued(RuntimeTaskKind::Personal), 1);
    assert_eq!(scheduler.queued(RuntimeTaskKind::Agent), 1);
    assert_eq!(scheduler.active_task_ids.len(), 3);
}

#[test]
fn limit_changes_drain_only_the_affected_category_without_interrupting_active_turns() {
    let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::new());
    for id in ["stand-in-1", "stand-in-2", "stand-in-3"] {
        scheduler.enqueue(turn(id, json!({"type":"stand_in_identity"})));
    }
    scheduler.enqueue(turn("personal", json!(null)));
    scheduler.enqueue(turn("personal-waiting", json!(null)));
    let mut settings = scheduler.settings.clone();
    settings.max_concurrent_stand_in_tasks = 2;
    let ready = scheduler.update_limits(settings.clone());
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].local_task_id, "stand-in-2");
    settings.max_concurrent_stand_in_tasks = 1;
    assert!(scheduler.update_limits(settings).is_empty());
    assert_eq!(scheduler.active(RuntimeTaskKind::StandIn), 2);
    assert!(scheduler.finish("stand-in-1").is_empty());
    assert_eq!(
        scheduler.finish("stand-in-2")[0].local_task_id,
        "stand-in-3"
    );
    assert_eq!(scheduler.queued(RuntimeTaskKind::Personal), 1);
}

#[test]
fn settings_rpc_persists_independent_partial_updates_and_rejects_invalid_limits() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home =
        super::super::tests::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let handler = RuntimeWorkRpcHandler::new("concurrency-test", "/bin/false");
            let patch=|command:&str,key:Value|json!({"overrides":{(command):key}});
            let first=patch("openSettings",json!({"key":null}));
            let second=patch("openSearch",json!({"key":"Control+K"}));
            let (a,b)=tokio::join!(handler.update_keybindings(first.clone()),handler.update_keybindings(second));
            assert_eq!(a.unwrap()["changed"],true);
            assert_eq!(b.unwrap()["changed"],true);
            let same=handler.update_keybindings(first).await.unwrap();
            assert_eq!(same["changed"],false);
            assert_eq!(same["keybindings"].as_array().unwrap().len(),2);
            handler.update_keybindings(patch("openSettings",Value::Null)).await.unwrap();
            assert_eq!(handler.get_keybindings().await.unwrap()["keybindings"],json!([{"command":"openSearch","key":"Control+K"}]));
            let initial = handler.update_runtime_settings(json!({
                "maxConcurrentTasks": 2,
                "maxConcurrentStandInTasks": 4,
                "maxConcurrentAgentTasks": 6,
            })).await.unwrap();
            assert_eq!(initial["maxConcurrentStandInTasks"], 4);
            let updated = handler
                .update_runtime_settings(json!({"maxConcurrentTasks":3}))
                .await
                .unwrap();
            assert_eq!(
                updated,
                json!({"maxConcurrentTasks":3,"maxConcurrentStandInTasks":4,"maxConcurrentAgentTasks":6})
            );
            let stored = super::super::system::read_runtime_settings();
            assert_eq!(serde_json::to_value(stored).unwrap(), updated);
            for invalid in [
                json!({}),
                json!({"maxConcurrentAgentTasks":0}),
                json!({"maxConcurrentStandInTasks":21}),
                json!({"maxConcurrentTasks":null}),
                json!({"maxConcurrentTasks":1.5}),
                json!({"maxConcurrentTasks":true}),
            ] {
                assert!(handler.update_runtime_settings(invalid).await.is_err());
                assert_eq!(handler.get_runtime_settings().await.unwrap(), updated);
            }
            let capacity = handler.get_runtime_capacity().await.unwrap();
            assert_eq!(capacity["limit"], 13);
            assert_eq!(capacity["categories"]["personal"]["limit"], 3);
            assert_eq!(capacity["categories"]["standIn"]["limit"], 4);
            assert_eq!(capacity["categories"]["agent"]["limit"], 6);
        });
}

#[test]
fn follow_up_owner_is_bound_to_original_task_and_persisted_with_the_queued_turn() {
    let root = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(root.path().join("tasks.json"));
    store.upsert_task(RuntimeTaskLink {
        local_task_id: "original-agent".into(),
        runtime_handle: json!({"origin":{"type":"board_task","executionId":"first-execution"}}),
        ..Default::default()
    });
    let mut follow_up = turn("original-agent", json!({"type":"board_task"}));
    follow_up.bind_task_kind(&store);
    assert_eq!(follow_up.task_kind(), RuntimeTaskKind::Agent);
    follow_up
        .request
        .extra
        .insert("origin".into(), json!({"type":"board_comment"}));
    let restored: SpawnTurnRequest =
        serde_json::from_value(serde_json::to_value(follow_up).unwrap()).unwrap();
    assert_eq!(restored.task_kind(), RuntimeTaskKind::Agent);
}

#[test]
fn creation_persists_the_resolved_origin_for_follow_up_ownership() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home =
        super::super::tests::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let mut handler = RuntimeWorkRpcHandler::new("origin-concurrency", "/bin/false");
            super::super::tests::native_history_test_support::install_native_model_discovery(
                &mut handler,
                root.path(),
            );
            for (id, nested_origin, top_origin, expected) in [
                (
                    "agent",
                    json!({"type":"project_automation"}),
                    None,
                    RuntimeTaskKind::Agent,
                ),
                (
                    "stand-in-chat-9001-primary",
                    json!({"type":"stand_in_identity","userId":9001,"deviceId":"origin-concurrency","standInId":null}),
                    None,
                    RuntimeTaskKind::StandIn,
                ),
                (
                    "top-level",
                    json!({"type":"stand_in_identity","userId":9001}),
                    Some(json!({"type":"project_automation"})),
                    RuntimeTaskKind::Agent,
                ),
            ] {
                let resolved_origin = top_origin.as_ref().unwrap_or(&nested_origin).clone();
                let mut payload = json!({
                    "taskId": id,
                    "workspacePath": root.path(),
                    "message": "queued origin fixture",
                    "queueIfBusy": true,
                    "executionRequest": {
                        "task_id": id,
                        "subtask_id": format!("{id}-initial"),
                        "prompt": "queued origin fixture",
                        "user_id": 9001,
                        "origin": nested_origin,
                    },
                });
                if let Some(origin) = top_origin {
                    payload["origin"] = origin;
                }
                assert_eq!(
                    handler.create_task(payload).await.unwrap()["accepted"],
                    true
                );
                let link = handler.local_task_link(id).unwrap();
                assert_eq!(link.runtime_handle["origin"], resolved_origin);
                let mut follow_up = turn(id, Value::Null);
                follow_up.request.extra.clear();
                follow_up.bind_task_kind(&handler.store);
                assert_eq!(follow_up.task_kind(), expected);
                assert_eq!(follow_up.request.extra["origin"], resolved_origin);
            }
        });
}

#[test]
fn existing_tasks_with_only_a_stored_execution_origin_keep_their_owner() {
    let root = tempfile::tempdir().unwrap();
    let store = RuntimeWorkStore::new(root.path().join("tasks.json"));
    for (id, origin, expected) in [
        (
            "old-agent",
            json!({"type":"project_automation"}),
            RuntimeTaskKind::Agent,
        ),
        (
            "old-stand-in",
            json!({"type":"connection_work","initiatedBy":"stand_in","userId":9001}),
            RuntimeTaskKind::StandIn,
        ),
    ] {
        store.upsert_task(RuntimeTaskLink {
            local_task_id: id.into(),
            runtime_handle: json!({"executionRequest":{"origin":origin}}),
            ..Default::default()
        });
        let mut follow_up = turn(id, Value::Null);
        follow_up.request.extra.clear();
        follow_up.bind_task_kind(&store);
        assert_eq!(follow_up.task_kind(), expected);
        assert_eq!(follow_up.request.extra["origin"], origin);
        assert_eq!(
            store.get_task_summary(id).unwrap().runtime_handle["origin"],
            origin
        );
        store.update_task(id, |task| {
            task.runtime_handle["executionRequest"]["origin"] = json!({"type":"board_task"})
        });
        let mut next = turn(id, json!({"type":"board_task"}));
        next.bind_task_kind(&store);
        assert_eq!(next.task_kind(), expected);
    }
}

#[test]
fn take_available_at_capacity_preserves_queue_sequences_without_churn() {
    let mut scheduler = RuntimeTurnScheduler::new(
        RuntimeSettings {
            max_concurrent_tasks: 1,
            max_concurrent_stand_in_tasks: 1,
            max_concurrent_agent_tasks: 1,
        },
        VecDeque::new(),
    );
    assert!(scheduler.enqueue(turn("p-active", Value::Null)).is_some());
    assert!(scheduler
        .enqueue(turn(
            "s-active",
            json!({"type":"connection_work","initiatedBy":"stand_in","userId":1}),
        ))
        .is_some());
    assert!(scheduler
        .enqueue(turn("a-active", json!({"type":"project_automation"})))
        .is_some());
    for id in ["p-q1", "p-q2", "p-q3"] {
        assert!(scheduler.enqueue(turn(id, Value::Null)).is_none());
    }

    let before: Vec<(i64, String)> = scheduler
        .queued_turns
        .iter_with_seq()
        .map(|(seq, item)| (seq, item.local_task_id.clone()))
        .collect();
    assert!(scheduler.take_available().is_empty());
    let after_full: Vec<(i64, String)> = scheduler
        .queued_turns
        .iter_with_seq()
        .map(|(seq, item)| (seq, item.local_task_id.clone()))
        .collect();
    assert_eq!(
        after_full, before,
        "full-capacity take_available must not pop/reinsert or mutate queued sequences"
    );

    let admitted = scheduler.finish("p-active");
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0].local_task_id, "p-q1");
    let after_admit: Vec<(i64, String)> = scheduler
        .queued_turns
        .iter_with_seq()
        .map(|(seq, item)| (seq, item.local_task_id.clone()))
        .collect();
    assert_eq!(
        after_admit,
        before[1..].to_vec(),
        "admitting the front turn must preserve remaining queued sequences"
    );
}

#[test]
fn take_available_skips_full_kind_and_merges_open_kinds_in_fifo_order() {
    let mut scheduler = RuntimeTurnScheduler::new(
        RuntimeSettings {
            max_concurrent_tasks: 1,
            max_concurrent_stand_in_tasks: 1,
            max_concurrent_agent_tasks: 1,
        },
        VecDeque::new(),
    );
    assert!(scheduler.enqueue(turn("p-active", Value::Null)).is_some());
    for i in 0..32 {
        assert!(scheduler
            .enqueue(turn(&format!("p-q{i}"), Value::Null))
            .is_none());
    }
    // Personal is full, StandIn & Agent have open slots but no queued work -> not schedulable.
    assert!(!scheduler.has_schedulable_kind());
    assert!(scheduler.peek_available_seqs().is_empty());

    // Enqueue one StandIn and one Agent turn behind the 32 Personal turns.
    scheduler.enqueue_queued(turn(
        "s-q1",
        json!({"type":"connection_work","initiatedBy":"stand_in","userId":1}),
    ));
    scheduler.enqueue_queued(turn("a-q1", json!({"type":"project_automation"})));
    assert!(scheduler.has_schedulable_kind());

    let admitted = scheduler.take_available();
    let ids: Vec<&str> = admitted.iter().map(|t| t.local_task_id.as_str()).collect();
    assert_eq!(ids, vec!["s-q1", "a-q1"]);
    assert_eq!(scheduler.queued(RuntimeTaskKind::Personal), 32);
    assert_eq!(scheduler.queued(RuntimeTaskKind::StandIn), 0);
    assert_eq!(scheduler.queued(RuntimeTaskKind::Agent), 0);
    assert!(!scheduler.has_schedulable_kind());
}

#[test]
fn peek_available_seqs_skips_active_session_followups_via_task_heads_and_preserves_fifo() {
    let mut scheduler = RuntimeTurnScheduler::new(
        RuntimeSettings {
            max_concurrent_tasks: 2,
            max_concurrent_stand_in_tasks: 1,
            max_concurrent_agent_tasks: 1,
        },
        VecDeque::new(),
    );
    assert!(scheduler
        .enqueue(turn("busy-session", Value::Null))
        .is_some());
    // Queue 256 follow-ups behind the active session, plus an idle task behind them.
    for i in 0..256 {
        let mut followup = turn("busy-session", Value::Null);
        followup.request.subtask_id = format!("followup-{i}");
        scheduler.enqueue_queued(followup);
    }
    assert!(!scheduler.has_ready_queued_kind(RuntimeTaskKind::Personal));
    assert_eq!(scheduler.available(RuntimeTaskKind::Personal), 1);
    // Also queue an idle task whose earliest turn is quota-waiting, followed by a ready turn.
    let mut quota_blocked = turn("idle-mixed", Value::Null);
    quota_blocked.request.subtask_id = "sub-quota".to_owned();
    quota_blocked.request.extra.insert(
        super::quota_recovery::MARKER.to_owned(),
        json!({
            "nextCheckAt": super::now_ms() + 60_000,
            "resetAt": null,
            "authIdentity": "",
            "account": null,
            "recovery": {
                "threadId": "th",
                "turnId": "tn",
                "originalPrompt": "p",
                "modelId": "m"
            }
        }),
    );
    scheduler.enqueue_queued(quota_blocked);
    let mut idle_ready_second = turn("idle-mixed", Value::Null);
    idle_ready_second.request.subtask_id = "sub-ready".to_owned();
    scheduler.enqueue_queued(idle_ready_second);
    assert!(scheduler.has_ready_queued_kind(RuntimeTaskKind::Personal));

    let mut idle_other = turn("idle-other", Value::Null);
    idle_other.request.subtask_id = "sub-other".to_owned();
    scheduler.enqueue_queued(idle_other);

    // One Personal slot is open: busy-session's 256 follow-ups collapse to 1 head entry,
    // idle-mixed's quota-blocked head advances to its ready follow-up (earlier than idle-other).
    let admitted = scheduler.take_available();
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0].local_task_id, "idle-mixed");
    assert_eq!(admitted[0].request.subtask_id, "sub-ready");

    // Releasing idle-mixed admits idle-other next; busy-session's 256 follow-ups remain queued.
    let next = scheduler.finish("idle-mixed");
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].local_task_id, "idle-other");
    assert_eq!(scheduler.queued(RuntimeTaskKind::Personal), 257);
}

#[test]
fn quota_deadlines_restore_fifo_across_tasks_without_polling_waiting_turns() {
    let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(2), VecDeque::new());
    let deadline = now_ms() + 3_600_000;
    let mut waiting = turn("first", Value::Null);
    waiting.request.extra.insert(
        super::quota_recovery::MARKER.to_owned(),
        json!({
            "nextCheckAt": deadline, "account": null,
            "recovery": {"threadId": "th", "turnId": "tn"}
        }),
    );
    scheduler.enqueue_queued(waiting);
    let kind = RuntimeTaskKind::Personal;
    assert_eq!(scheduler.available(kind), 2);
    assert!(!scheduler.has_ready_queued_kind(kind));
    assert!(scheduler.peek_available_seqs().is_empty());

    scheduler.enqueue_queued(turn("second", Value::Null));
    scheduler.enqueue_queued(turn("first", Value::Null));
    let before = scheduler.peek_available_seqs();
    let after = scheduler.peek_available_seqs_at(deadline, |_, _| true);
    assert_eq!(after.len(), 2);
    assert_eq!(before.len(), 2);
    assert!(after[0] < before[0]);
    assert_eq!(after[1], before[0]);
}

#[test]
fn disconnected_account_queue_keeps_slots_free_and_wakes_in_original_order() {
    for count in [16, 4096] {
        let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(2), VecDeque::new());
        scheduler.bind_backend_connection(Arc::new(Mutex::new(None)));
        for i in 0..count {
            let mut waiting = turn(&format!("account-{i}"), Value::Null);
            waiting
                .request
                .extra
                .insert("savedRoleGrantAccount".into(), json!({"controlUserId": 1}));
            scheduler.enqueue_queued(waiting);
        }
        let kind = RuntimeTaskKind::Personal;
        let start = std::time::Instant::now();
        for _ in 0..1000 {
            assert!(!scheduler.has_ready_queued_kind(kind));
            assert_eq!(scheduler.available(kind), 2);
            assert!(scheduler.peek_available_seqs().is_empty());
        }
        eprintln!(
            "{count} account waits, 1000 admission checks: {:?}",
            start.elapsed()
        );
        scheduler.enqueue_queued(turn("account-0", Value::Null));
        scheduler.enqueue_queued(turn("independent", Value::Null));
        assert_eq!(scheduler.available(kind), 0);
        let before = scheduler.peek_available_seqs();
        scheduler.backend_connection = None;
        let after = scheduler.peek_available_seqs();
        assert_eq!(after.len(), 2);
        assert_eq!(before.len(), 2);
        assert!(after[0] < after[1] && after[1] < before[0]);
    }
}

#[test]
fn restored_turn_leaves_no_head_when_credentials_change_before_removal() {
    let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::new());
    let mut restored = turn("issue", Value::Null);
    restored
        .request
        .extra
        .insert(RESTORED_TURN_MARKER.into(), json!(true));
    restored.request.extra.insert(
        "savedRoleGrantAccount".into(),
        json!({"controlUserId": 1, "issueIdentity": "issue"}),
    );
    scheduler.enqueue_queued(restored);
    let seq = scheduler.first_local_seq("issue").unwrap();
    // Reproduce the registration predicate changing without sleeping until token expiry.
    let request = &mut scheduler.queued_turns.turns.get_mut(&seq).unwrap().request;
    let registration = ControlConnectionReadiness::AwaitingRegistration;
    assert!(!registration.waits_for(request));
    request.auth_token = Some("needs-refresh".into());
    assert!(registration.waits_for(request));
    scheduler.queued_turns.remove_by_seq(seq).unwrap();
    assert_eq!(scheduler.available(RuntimeTaskKind::Personal), 1);
    assert!(scheduler.peek_available_seqs().is_empty());
}

#[test]
fn registration_wait_uses_each_restored_credential_expiry() {
    let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(2), VecDeque::new());
    scheduler.bind_backend_device_route(Some(Arc::new(Mutex::new(None))));
    for (id, claims) in [
        ("first", "eyJleHAiOjQxMDI0NDQ4MDB9"),
        ("second", "eyJleHAiOjQxMDI0NDQ4MDJ9"),
    ] {
        let mut restored = turn(id, Value::Null);
        restored.request.auth_token = Some(format!("header.{claims}.signature"));
        restored
            .request
            .extra
            .insert(RESTORED_TURN_MARKER.into(), json!(true));
        restored
            .request
            .extra
            .insert("compiledContinuationAccount".into(), json!({}));
        restored.request.extra.insert(
            "savedRoleGrantAccount".into(),
            json!({"controlUserId":1,"issueIdentity":"issue"}),
        );
        scheduler.enqueue_queued(restored);
    }
    let first = scheduler.first_local_seq("first").unwrap();
    let second = scheduler.first_local_seq("second").unwrap();
    let expiry = 4_102_444_800_000;
    let ready = |now| {
        scheduler
            .ready_heads_at([true; 3], now)
            .map(|(seq, _)| seq)
            .collect::<Vec<_>>()
    };
    assert_eq!(ready(expiry - 1), [first, second]);
    assert_eq!(ready(expiry), [second]);
    assert!(ready(expiry + 2000).is_empty());
    scheduler.bind_backend_device_route(None);
    assert_eq!(scheduler.peek_available_seqs(), [first, second]);
}

#[test]
fn registration_backlog_exposes_one_task_head_before_independent_work() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    for count in [16, 4096] {
        let mut scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(2), VecDeque::new());
        scheduler.bind_backend_device_route(Some(Arc::new(Mutex::new(None))));
        let expiry = 4_102_444_800_i64;
        for offset in 0..count {
            let mut restored = turn("busy", Value::Null);
            let claims = URL_SAFE_NO_PAD.encode(format!(r#"{{"exp":{}}}"#, expiry + offset));
            restored.request.auth_token = Some(format!("header.{claims}.signature"));
            restored
                .request
                .extra
                .insert(RESTORED_TURN_MARKER.into(), json!(true));
            restored
                .request
                .extra
                .insert("compiledContinuationAccount".into(), json!({}));
            restored.request.extra.insert(
                "savedRoleGrantAccount".into(),
                json!({"controlUserId":1,"issueIdentity":"issue"}),
            );
            scheduler.enqueue_queued(restored);
        }
        scheduler.enqueue_queued(turn("independent", Value::Null));
        let first = scheduler.first_local_seq("busy").unwrap();
        let independent = scheduler.first_local_seq("independent").unwrap();
        // The windows share an early block, then split near their expiry.
        let now = 2_000_000_000_000;
        assert_eq!(
            scheduler.peek_available_seqs_at(expiry * 1000 - 1, |_, _| true),
            [first, independent]
        );
        let ready = |at| {
            scheduler
                .ready_heads_at([true; 3], at)
                .map(|(seq, _)| seq)
                .collect::<Vec<_>>()
        };
        assert_eq!(ready(now), [first, independent]);
        assert_eq!(
            ready((expiry + count - 2) * 1000),
            [independent - 1, independent]
        );
        assert_eq!(ready((expiry + count) * 1000), [independent]);
        scheduler.enqueue_forced(turn("busy", Value::Null));
        let start = std::time::Instant::now();
        for _ in 0..1000 {
            assert_eq!(
                scheduler.peek_available_seqs_at(now, |_, _| true),
                [independent]
            );
        }
        eprintln!(
            "{count} restored turns, 1000 registration scheduling checks: {:?}",
            start.elapsed()
        );
    }
}
