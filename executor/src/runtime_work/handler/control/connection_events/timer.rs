//! Device-owned one-shot timers use the subscription deadline without an external collector.
use super::*;
use crate::runtime_work::handler::{acp_turns, turns};

pub(super) const ID: &str = "wework/timer";

impl RuntimeWorkRpcHandler {
    // Local deadlines must progress even on devices without a DSH host.
    // A single sleep covers every durable timer, including after restart.
    pub(in crate::runtime_work::handler) async fn run_timer_schedule(self) {
        if let Err(error) = event_store::recover_timer_retries(&self.event_subscription_path()) {
            log_executor_event("Timer recovery failed", &[("code", error.code)]);
        }
        let mut workers = stream::FuturesUnordered::new();
        let mut active = Vec::<String>::new();
        let mut retry_at = tokio::time::Instant::now();
        loop {
            tokio::select! {
                Some(done) = workers.next(), if !active.is_empty() => {
                    active.retain(|id| id != &done);
                }
                next = async {
                    if retry_at > tokio::time::Instant::now() {
                        tokio::time::sleep_until(retry_at).await;
                    }
                    self.next_due_timer(&active).await
                }, if active.len() < 4 => match next {
                    Ok(Some((id, snapshot))) => {
                        active.push(id.clone());
                        workers.push(self.deliver_timer(id, snapshot));
                    }
                    Ok(None) => {}
                    Err(error) => {
                        log_executor_event("Timer dispatch deferred", &[("code", error.code)]);
                        retry_at = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
                    }
                }
            }
        }
    }

    async fn deliver_timer(&self, id: String, snapshot: Value) -> String {
        if let Err(error) = Box::pin(self.poll_subscription(&id, snapshot, &mut false)).await {
            log_executor_event("Timer delivery deferred", &[("code", error.code)]);
        }
        id
    }

    pub(super) async fn next_due_timer(
        &self,
        active: &[String],
    ) -> Result<Option<(String, Value)>, AppIpcError> {
        let path = self.event_subscription_path();
        let Some((id, deadline)) = event_store::next_timer(&path, active)? else {
            self.timer_schedule_changed.notified().await;
            return Ok(None);
        };
        let remaining = deadline.saturating_sub(now_ms());
        if remaining > 0 {
            tokio::select! {
                _ = self.timer_schedule_changed.notified() => return Ok(None),
                _ = tokio::time::sleep(std::time::Duration::from_millis(remaining as u64)) => {},
            }
        }
        Ok(event_store::claim_due_timer(&path, &id, deadline)?.map(|record| (id, record)))
    }
}

pub(super) fn provider() -> Value {
    json!({
        "id":ID, "displayName":"定时唤醒 / Timer", "resourceKinds":["delay"],
        "availability":{"status":"ready"}, "eventTypes":["timer.elapsed"],
        "resourceQuerySchema":{"type":"string","description":"Positive minutes as text, e.g. 5 or 0.5. Rounded up to seconds. Subscribe once per key with the returned source, omit match and timeout_seconds, then finish the turn. The delay starts at subscription. The owning executor must be running for delivery."}
    })
}

pub(super) fn resources(args: &Value) -> Result<Value, AppIpcError> {
    if args["kind"] != "delay" || args.get("cursor").is_some() {
        return Err(invalid("Timer requires kind delay and no cursor"));
    }
    let minutes = args["query"].as_str().unwrap_or_default().trim();
    let seconds = (minutes.parse::<f64>().unwrap_or_default() * 60.0).ceil();
    if !(1.0..=f64::from(u32::MAX)).contains(&seconds) {
        return Err(invalid(
            "Enter positive minutes within the 32-bit seconds limit",
        ));
    }
    Ok(json!({"items":[source(seconds as u32)],"hasMore":false}))
}

fn source(seconds: u32) -> Value {
    json!({"providerId":ID,"profile":"local","kind":"delay","id":seconds.to_string(),
        "name":format!("Timer · {seconds}s")})
}

pub(super) fn duration(args: &Value, filter: &Value) -> Result<u32, AppIpcError> {
    let seconds = args["source"]["id"]
        .as_str()
        .and_then(|id| id.parse::<u32>().ok())
        .filter(|&s| s > 0 && args["source"] == source(s))
        .ok_or_else(|| invalid("Use the exact discovered timer resource"))?;
    if args.get("timeout_seconds").is_some()
        || !filter.as_object().is_some_and(|fields| fields.is_empty())
    {
        return Err(invalid(
            "Timer waits use the discovered delay. Omit match and timeout_seconds",
        ));
    }
    Ok(seconds)
}

pub(super) fn acp_generation(link: &RuntimeTaskLink) -> Option<Value> {
    let generation = link.runtime_handle["executorSession"]["turnGeneration"]
        .as_str()
        .filter(|value| !value.is_empty())?;
    let request = &link.runtime_handle["executionRequest"];
    Some(json!([
        generation,
        request["user_id"],
        request["runtime_command_id"],
        request["client_user_message_id"]
    ]))
}

impl RuntimeWorkRpcHandler {
    // Report a policy rejection without admitting input. A different native
    // session must still follow the normal cancellation path.
    pub(super) fn reject_unsupported_acp_timer(
        &self,
        id: &str,
        record: &mut Value,
        link: &RuntimeTaskLink,
    ) -> Result<bool, AppIpcError> {
        let task = &link.local_task_id;
        let handle = &link.runtime_handle;
        let origin = &handle["origin"];
        let grant = &handle["executionRequest"]["standInDelegation"];
        if record["status"] != "pending"
            || record["wake_reason"] != "timer"
            || record["device_id"] != self.device_id
            || record["task_id"] != *task
            || record.get("ci_binding").is_some()
            || !record["operation_id"].is_null()
            || !record["waiting_goal"].is_null()
            || link.runtime != "acp"
            || acp_turns::is_protected_opencode_task(link)
            || origin["type"] != "stand_in_task"
            || origin["initiatedBy"] != "stand_in"
            || origin
                .get("deviceId")
                .is_some_and(|device| device != &record["device_id"])
            || grant["sourceTaskId"].as_str().is_none_or(str::is_empty)
            || origin
                .get("sourceTaskId")
                .is_some_and(|source| source != &grant["sourceTaskId"])
            || session::binding(link)? != record["session"]
        {
            return Ok(false);
        }
        let mut request = runtime_event_request_from_link(link);
        if request.extra.get("standInDelegation") != Some(grant)
            || !crate::runtime_work::stand_in_requires_confirmation(&request)
        {
            return Ok(false);
        }
        request.subtask_id = format!("connection-event:{id}");
        request.extra.insert(
            "resource_event_keys".into(),
            record["resource_event_keys"].clone(),
        );
        let Err(policy) = acp_turns::validate_acp_execution_policy(&request, false, false) else {
            return Ok(false);
        };
        // A legacy timer without a turn identity can only settle its own receipt.
        if record["timer_turn"].is_array()
            && acp_generation(link).as_ref() == record.get("timer_turn")
            && link.status == "done"
            && !link.running
            && link.interaction_status.is_none()
        {
            // Collection already holds the event gate. Never wait for a send
            // here or hold the global scheduler across a SQLite transaction.
            // A busy task leaves the receipt pending for the next dispatch.
            let Ok(_send) = self.task_send_gate(task).try_lock_owned() else {
                return Ok(true);
            };
            if self.is_busy_for_message_sequence(task)
                || self
                    .turn_scheduler
                    .lock()
                    .expect("turn scheduler poisoned")
                    .reservation_owner(task)
                    .is_some()
            {
                return Ok(true);
            }
            let settled = self
                .store
                .try_settle_task_when(
                    task,
                    |current| {
                        current.status == "done"
                            && !current.running
                            && current.interaction_status.is_none()
                            && current.snapshot_revision == link.snapshot_revision
                            && acp_generation(current).as_ref() == record.get("timer_turn")
                    },
                    |current| {
                        turns::fail_unlaunched_turn(current, &request, &policy);
                        (false, None)
                    },
                    || (),
                )
                .map_err(|error| AppIpcError::new("runtime_task_save_failed", error.to_string()))?;
            if settled.is_none() {
                return Ok(true);
            }
        }
        record["status"] = json!("needs_attention");
        record["error_code"] = json!(policy.code);
        self.save_event_subscription(id, record)?;
        Ok(true)
    }
}

#[test]
fn reject_invalid_delays_and_conflicting_deadlines() {
    for query in ["0", "-1", "NaN", "inf", "1e20", "soon"] {
        assert!(resources(&json!({"kind":"delay","query":query})).is_err());
    }
    let args = json!({"source":source(60),"timeout_seconds":30});
    assert!(duration(&args, &json!({})).is_err());
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // Hold the isolated executor home across restart.
async fn delegated_acp_timer_rejection_finishes_without_admitting_a_turn() {
    use super::super::tests::{context, EnvGuard};

    let _guard = crate::test_env::lock();
    for case in [
        "delegated",
        "full",
        "rotated",
        "later_turn",
        "new_command",
        "legacy",
    ] {
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path().to_str().unwrap());
        let open = || RuntimeWorkRpcHandler::new("control-test-device", "unused");
        let handler = open();
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            "caller".into(),
            root.path().display().to_string(),
            "Timer".into(),
            "acp",
        );
        link.status = "done".into();
        link.running = false;
        link.runtime_handle = json!({
            "runtime":"acp","providerInstanceId":"antigravity","providerRevision":"r1",
            "executorSession":{"sessionId":"original"},"lastTurnId":"previous",
            "messages":[{"id":"armed","role":"assistant","status":"done","completedAt":100,"content":"Armed"}],
            "executionRequest":{"user_id":7,"client_user_message_id":"client"}
        });
        if case != "legacy" {
            link.runtime_handle["executorSession"]["turnGeneration"] = json!("first");
        }
        handler.store.upsert_task(link);
        let caller = context("caller");
        let resources = handler
            .control_operation(
                &caller,
                "list_connection_event_resources",
                json!({"provider_id":ID,"kind":"delay","query":"5"}),
            )
            .await
            .unwrap();
        let armed = handler
            .control_operation(
                &caller,
                "subscribe_connection_events",
                json!({"subscription_key":"delay","source":resources["items"][0],
                "wait_for_event":true,"continuation":"Resume"}),
            )
            .await
            .unwrap();
        assert_eq!(armed["subscription"]["status"], "armed");
        assert!(armed["subscription"].get("timer_turn").is_none());
        let id = handler.subscription_id("caller", "delay");
        handler.store.update_task("caller", |link| {
            let handle = &mut link.runtime_handle;
            let mut origin = json!({"type":"stand_in_task","initiatedBy":"stand_in","askBeforeAct":true,"userId":7});
            if matches!(case, "full" | "rotated") {
                origin["sourceTaskId"] = json!("owner");
                origin["standInId"] = json!("@primary");
                origin["deviceId"] = json!("control-test-device");
            }
            handle["origin"] = origin.clone();
            handle["executionRequest"]["origin"] = origin;
            handle["executionRequest"]["standInDelegation"] = json!({"sourceTaskId":"owner","askBeforeAct":true});
            match case {
                "rotated" => handle["executorSession"]["sessionId"] = json!("other"),
                "later_turn" => handle["executorSession"]["turnGeneration"] = json!("second"),
                "new_command" => handle["executionRequest"]["runtime_command_id"] = json!("next"),
                _ => {}
            }
        }).unwrap();
        event_store::transact(&handler.event_subscription_path(), |state| {
            state["operations"][&id]["source"]["enabledAfter"] = json!("2020-01-01T00:00:00Z");
            Ok(())
        })
        .unwrap();
        drop(handler);
        if case == "delegated" {
            let handler = open();
            let mut persisted =
                runtime_event_request_from_link(&handler.store.get_task("caller").unwrap());
            crate::runtime_work::api_context::inject_current_session(
                &mut persisted,
                &handler.device_id,
                "caller",
            );
            let delegated = ControlContext::for_connection_events(&persisted).unwrap();
            assert_eq!(
                handler
                    .control_operation(&delegated, "list_connection_event_subscriptions", json!({}))
                    .await
                    .unwrap_err()
                    .code,
                "permission_denied"
            );
        }
        if case == "full" {
            let handler = open();
            let busy = handler.task_send_gate("caller").try_lock_owned().unwrap();
            Box::pin(handler.dispatch_conversation_connection_events(true, false))
                .await
                .unwrap();
            assert_eq!(handler.store.get_task("caller").unwrap().status, "done");
            drop(busy);
        }
        let mut failure = None;
        for _ in 0..2 {
            let handler = open();
            Box::pin(handler.dispatch_conversation_connection_events(true, false))
                .await
                .unwrap();
            let saved = event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| Ok(state["operations"][&id].clone()),
            )
            .unwrap();
            let task = handler.store.get_task("caller").unwrap();
            if case == "rotated" {
                assert_eq!(saved["status"], "cancelled");
                assert_eq!(saved["error_code"], "native_session_changed");
            } else {
                assert_eq!(
                    saved["error_code"], "unsupported_execution_policy",
                    "{case}"
                );
                assert_eq!(saved["status"], "needs_attention", "{case}");
            }
            assert!(saved["operation_id"].is_null());
            let diagnostic = &task.runtime_handle["startupFailure"];
            if matches!(case, "delegated" | "full") {
                assert_eq!(task.status, "failed", "{case}");
                assert_eq!(diagnostic["code"], "unsupported_execution_policy");
                assert_eq!(
                    failure.get_or_insert_with(|| diagnostic.clone()),
                    diagnostic
                );
            } else {
                assert_eq!(task.status, "done", "{case}");
                assert!(diagnostic.is_null());
            }
            assert!(handler.command_journal.lock().unwrap().is_empty());
        }
    }
}
