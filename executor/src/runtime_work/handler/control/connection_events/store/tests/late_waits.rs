//! A late projection must not take ownership of an earlier completion.
use super::*;
use crate::runtime_work::handler::{
    control::execution::continuation_operation_id, turns::read_runtime_turn_state, SpawnTurnRequest,
};

pub(super) fn begin_next_turn(handler: &RuntimeWorkRpcHandler, wait: &Value) {
    // The previous result saw both waits. Only checks survives into the turn
    // that replaces it, before that replacement reaches the task.
    let mut delivered = wait.clone();
    delivered["status"] = json!("delivered");
    delivered["operation_id"] = json!("next");
    handler
        .save_event_subscription("trigger", &delivered)
        .unwrap();
    handler
        .store
        .try_update_task("caller", |link| {
            assert_eq!(
                link.runtime_handle["standInResult"]["ciWaits"]["trigger"],
                true
            );
            link.runtime_handle["executionRequest"]["runtime_command_id"] = json!("next");
            link.runtime_handle["lastTurnId"] = json!("second");
        })
        .unwrap();
}

pub(super) fn interrupt_projection(
    handler: &RuntimeWorkRpcHandler,
    wait: &Value,
    other: &str,
    finish_at: &str,
    sql: &rusqlite::Connection,
    interrupt: &str,
) {
    // Commit the second wait to the journal, but let native completion
    // observe only the first wait before the task projection catches up.
    let checks = handler.subscription_id("caller", "checks");
    let superseded: &[&str] = if matches!(finish_at, "replace" | "next_replace") {
        &[checks.as_str()]
    } else {
        &[]
    };
    sql.execute_batch(interrupt).unwrap();
    assert_eq!(
        handler
            .save_event_subscription_replacing(other, wait, superseded)
            .unwrap_err()
            .code,
        "control_storage_failed"
    );
    sql.execute_batch("DROP TRIGGER interrupt_write").unwrap();
}

pub(super) fn interrupted(finish_at: &str) -> bool {
    matches!(
        finish_at,
        "late" | "late_queued" | "late_sole" | "late_worktree" | "replace" | "next_replace"
    )
}

pub(super) fn receipt<'a>(finish_at: &str, expected: &'a str) -> &'a str {
    // An unrelated command keeps the assignment queued independently of the CI result.
    match finish_at {
        "late_queued" | "visible" => "queued",
        _ => expected,
    }
}

pub(super) async fn close(
    handler: &RuntimeWorkRpcHandler,
    mut wait: Value,
    other: &str,
    terminal: &str,
    finish_at: &str,
    reopen: impl FnOnce() -> RuntimeWorkRpcHandler,
) {
    let waiting = handler.store.get_task("caller").unwrap();
    let checks = handler.subscription_id("caller", "checks");
    let checks = checks.as_str();
    let operation = continuation_operation_id(
        &handler.device_id,
        "caller",
        &format!("connection-event:{checks}"),
    );
    let replaced = matches!(finish_at, "replace" | "next_replace");
    let discarded = finish_at == "discarded";
    let worktree = finish_at == "late_worktree" || discarded;
    let sole = finish_at == "late_sole" || worktree;
    let queued = matches!(finish_at, "late_queued" | "visible") || sole;
    let visible = finish_at == "visible";
    if visible {
        assert_eq!(
            waiting.runtime_handle["standInResult"]["ciWaits"][other],
            true
        );
    } else {
        assert_eq!(
            waiting.runtime_handle["standInResult"]["ciWaits"],
            json!({(checks):true})
        );
        if !discarded {
            handler.save_event_subscription(other, &wait).unwrap();
        }
    }
    if !replaced {
        let mut first = wait.clone();
        if queued {
            first["subscription_key"] = json!("checks");
            first["status"] = json!("pending");
            first["operation_id"] = json!(operation);
            first["continuation"] = json!("Inspect the CI result");
            first["source"] = json!({"name":"Repository"});
            first["events"] = json!([{"id":"terminal","text":"Checks failed","topicId":"pr"}]);
            first["resource_event_keys"] = json!(["a".repeat(64)]);
            handler.save_event_subscription(checks, &first).unwrap();
            // Hold admission until cancellation recovery finishes. Otherwise the
            // quota waker can launch the queued turn and change the generation.
            handler
                .startup_recovery_deferred
                .store(true, Ordering::Release);
            for command in std::iter::once(operation.as_str()).chain((!sole).then_some("unrelated"))
            {
                let mut request = runtime_event_request_from_link(&waiting);
                if worktree {
                    request.extra.insert(
                        "deferred_worktree_source_path".into(),
                        json!(waiting.workspace_path),
                    );
                }
                let input = if command == operation {
                    request.extra.insert(
                        "resource_event_keys".into(),
                        first["resource_event_keys"].clone(),
                    );
                    json!({"prompt":first["continuation"],"message":event_user_message_presentation(&first)["content"],"resourceEventKeys":first["resource_event_keys"]})
                } else {
                    json!({"prompt":"Keep the unrelated command"})
                };
                request.prompt = input["prompt"].clone();
                request.extra.insert("runtime_command_input".into(), input);
                request
                    .extra
                    .insert("runtime_command_id".into(), json!(command));
                request
                    .extra
                    .insert("client_user_message_id".into(), json!(command));
                handler
                    .queue_turn(SpawnTurnRequest::new(
                        "caller".into(),
                        "codex".into(),
                        request,
                    ))
                    .await
                    .unwrap();
            }
        }
        first["status"] = json!(terminal);
        if terminal == "needs_attention" {
            first["delivery_rejected"] = json!(true);
            first["error_code"] = json!("assignment_revoked");
        }
        handler.save_event_subscription(checks, &first).unwrap();
    }
    let mut sibling = runtime_event_request_from_link(&waiting);
    if queued {
        sibling
            .extra
            .insert("resource_event_keys".into(), json!(["a".repeat(64)]));
        assert!(handler
            .prepare_resource_event_request("caller", &mut sibling)
            .unwrap()
            .is_some());
    }
    let restored = sole.then(reopen);
    let handler = restored.as_ref().unwrap_or(handler);
    let pending = handler.store.get_task("caller").unwrap();
    if discarded {
        assert!(!ci::waiting(&pending));
        assert_eq!(handler.queued_local_task_position("caller"), None);
        assert_eq!(
            pending.runtime_handle["standInResult"]["status"],
            "waiting_ci"
        );
        handler
            .dispatch_conversation_connection_events(true, false)
            .await
            .unwrap();
        let link = handler.store.get_task("caller").unwrap();
        assert_eq!(
            link.runtime_handle["standInResult"]["errorCode"],
            "ci_command_discarded"
        );
        assert!(read_runtime_turn_state(&handler.turn_queue_path)
            .unwrap()
            .queued_turns
            .is_empty());
        return;
    }
    assert!(ci::waiting(&pending));
    assert_eq!(
        pending.runtime_handle["standInResult"]["status"],
        "waiting_ci"
    );
    read(
        &handler.event_subscription_path(),
        Scope::ActiveOperations,
        |state| {
            let first = &state["operations"][checks];
            if visible {
                assert!(ci::queue_cleanup_pending(first));
                assert!(first.get("ci_settlement_pending").is_none());
            } else {
                assert_eq!(first["ci_settlement_pending"], true);
                assert_eq!(first["ci_settlement_owner"], checks);
            }
            Ok(())
        },
    )
    .unwrap();
    if queued {
        // Stop after the durable cancel, before the normal queue cleanup.
        // Recover twice while the late wait is still armed.
        let queue = || {
            read_runtime_turn_state(&handler.turn_queue_path)
                .unwrap()
                .queued_turns
        };
        assert_eq!(queue().len(), if sole { 1 } else { 2 });
        if worktree {
            assert_eq!(handler.queued_local_task_position("caller"), None);
            // The sibling may be considered before subscription maintenance.
            let mut fresh = sibling.clone();
            assert!(handler
                .prepare_resource_event_request("caller", &mut fresh)
                .unwrap()
                .is_none());
        } else if sole {
            // Exercise startup order: before backend_connection connects, a signed-in
            // queued CI turn parks instead of failing; once resolved, the scheduler
            // rejects the cancelled subscription before event maintenance runs.
            handler.drain_queued_turns().await.unwrap();
            assert_eq!(queue().len(), 1);
            let connection = ConnectionConfig {
                backend_url: "https://backend.invalid".into(),
                auth_token: "test-session".into(),
                authenticated_user_id: Some(7),
                ..Default::default()
            };
            *handler.backend_connection.lock().unwrap() = Some(connection.clone());
            *handler.verified_connection_owner.lock().unwrap() = Some((
                crate::runtime_work::handler::runtime_owner::connection_owner_key(&connection),
                Some(7),
            ));
            assert_eq!(
                handler.drain_queued_turns().await.unwrap_err().code,
                "subscription_cancelled"
            );
            assert_eq!(queue().len(), 1);
            // Parking a different task also releases capacity and admits queued
            // work. The cancelled command must stay unstarted until cleanup.
            crate::runtime_work::handler::automatic_turns::tests::park_unrelated_automatic_turn(
                handler,
            )
            .await;
            let parked = read_runtime_turn_state(&handler.turn_queue_path).unwrap();
            assert_eq!(parked.queued_turns.len(), 2);
            assert_eq!(parked.queued_turns[0].local_task_id, "waiting-work");
            assert_eq!(
                parked.queued_turns[1].request.extra["runtime_command_id"],
                operation
            );
            assert_eq!(
                parked.commands[&command_journal::key("caller", &operation)].state,
                command_journal::CommandState::Queued
            );
            assert_eq!(
                handler.store.get_task("caller").unwrap().runtime_handle["executionRequest"]
                    ["runtime_command_id"],
                "original"
            );
            assert!(handler.remove_queued_turn("waiting-work").await.unwrap());
            assert_eq!(queue().len(), 1);
        }
        for pass in 0..2 {
            let snapshot = read(
                &handler.event_subscription_path(),
                Scope::Row("operations", checks),
                |state| Ok(state["operations"][checks].clone()),
            )
            .unwrap();
            assert_eq!(ci::queue_cleanup_pending(&snapshot), pass == 0);
            if !visible {
                assert_eq!(snapshot["ci_settlement_pending"], true);
                assert!(ci::owns_result(&snapshot, &pending));
            }
            handler
                .poll_conversation_subscription(checks, snapshot)
                .await
                .unwrap();
            let remaining = queue();
            let current = handler.store.get_task("caller").unwrap();
            assert!(ci::waiting(&current));
            handler.check_current_ci_binding(&waiting).unwrap();
            if sole {
                assert!(remaining.is_empty());
                assert_eq!(current.status, "done");
            } else {
                assert_eq!(remaining.len(), 1);
                assert_eq!(
                    remaining[0].request.extra["runtime_command_id"],
                    "unrelated"
                );
                assert_eq!(current.status, "queued");
            }
            assert_eq!(
                current.runtime_handle["executionRequest"]["runtime_command_id"],
                "original"
            );
        }
        assert!(handler
            .prepare_resource_event_request("caller", &mut sibling)
            .unwrap()
            .is_none());
        assert_eq!(
            sibling.extra["resource_event_keys"],
            json!(["a".repeat(64)])
        );
    }
    wait["status"] = json!("cancelled");
    handler.save_event_subscription(other, &wait).unwrap();
}
