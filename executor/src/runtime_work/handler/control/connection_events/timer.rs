//! Device-owned one-shot timers use the subscription deadline without an external collector.
use super::*;
use crate::runtime_work::handler::{acp_turns, turns};

pub(super) const ID: &str = "wework/timer";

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

impl RuntimeWorkRpcHandler {
    // A timer armed before a delegation change can lose its event grant.
    // Surface the same policy failure as turn preparation without admitting input.
    pub(super) fn reject_denied_timer(
        &self,
        id: &str,
        mut record: Value,
        link: &RuntimeTaskLink,
        mut request: ExecutionRequest,
        denied: AppIpcError,
    ) -> Result<(), AppIpcError> {
        let task = &link.local_task_id;
        let handle = &link.runtime_handle;
        if record["status"] != "pending"
            || record["wake_reason"] != "timer"
            || record["device_id"] != self.device_id
            || record.get("ci_binding").is_some()
            || !record["operation_id"].is_null()
            || !record["waiting_goal"].is_null()
            || link.runtime != "acp"
            || acp_turns::is_protected_opencode_task(link)
            || handle["origin"]["type"] != "stand_in_task"
            || handle["origin"]["initiatedBy"] != "stand_in"
            || !handle["executionRequest"]["standInDelegation"].is_object()
            || request.extra.get("standInDelegation")
                != handle["executionRequest"].get("standInDelegation")
            || !crate::runtime_work::stand_in_requires_confirmation(&request)
        {
            return Err(denied);
        }
        request.subtask_id = format!("connection-event:{id}");
        request.extra.insert(
            "resource_event_keys".into(),
            record["resource_event_keys"].clone(),
        );
        let Err(policy) = acp_turns::validate_acp_execution_policy(&request, false, false) else {
            return Err(denied);
        };
        // Only the unchanged, idle task can own this failure. A newer turn wins.
        if !self.is_busy_for_message_sequence(task) {
            self.with_reservation_owner(task, None, || {
                self.store.try_update_task_when(
                    task,
                    |current| {
                        current.status == "done"
                            && !current.running
                            && current.interaction_status.is_none()
                            && current.snapshot_revision == link.snapshot_revision
                    },
                    |current| turns::fail_unlaunched_turn(current, &request, &policy),
                )
            })
            .transpose()
            .map_err(|error| AppIpcError::new("runtime_task_save_failed", error.to_string()))?;
        }
        record["status"] = json!("needs_attention");
        record["error_code"] = json!(policy.code);
        self.save_event_subscription(id, &record)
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
