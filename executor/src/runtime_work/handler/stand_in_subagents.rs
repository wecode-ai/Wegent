//! Wake a stand-in after a queue-only native subagent result.
use super::*;
use crate::runtime_work::lifecycle::{native_execution_state, NativeExecutionPhase};

pub(super) struct NativeSubagentCompletion {
    thread: String,
    parent_turn: String,
    process_generation: u64,
    child_thread: String,
    automatic: bool,
    final_answer_started: bool,
}

pub(super) fn observe(
    route: &mut RuntimeThreadEventRoute,
    message: &CodexNotification,
) -> Option<NativeSubagentCompletion> {
    let method = message["method"].as_str()?;
    let params = &message["params"];
    if method == "turn/started" {
        route.stand_in_final_turn = None;
    }
    if !matches!(method, "item/started" | "item/completed") {
        return None;
    }
    let turn = params["turnId"].as_str()?;
    let item = &params["item"];
    if item["type"] == "agentMessage"
        && matches!(item["phase"].as_str(), Some("final_answer" | "finalAnswer"))
    {
        route.stand_in_final_turn = Some(turn.to_owned());
    }
    if method != "item/completed"
        || item["type"] != "subAgentActivity"
        || item["kind"] != "completed"
    {
        return None;
    }
    Some(NativeSubagentCompletion {
        thread: params["threadId"].as_str()?.to_owned(),
        parent_turn: turn.to_owned(),
        process_generation: message.process_generation(),
        child_thread: item["agentThreadId"].as_str()?.to_owned(),
        automatic: super::automatic_turns::is_automatic_input(&route.request),
        final_answer_started: route.stand_in_final_turn.as_deref() == Some(turn),
    })
}

impl NativeSubagentCompletion {
    fn eligible_owner(&self, link: &RuntimeTaskLink, device: &str) -> Option<i64> {
        let origin = &link.runtime_handle["origin"];
        let user = origin["userId"].as_i64()?;
        if !crate::runtime_work::is_stand_in_origin(origin)
            || !super::stand_in_role_delegation::owned_role_task(link, user, device)
            || link.runtime != "codex"
            || link.thread_id.as_deref() != Some(self.thread.as_str())
            || matches!(link.status.as_str(), "archived" | "cancelled" | "failed")
            || link.interaction_status.is_some()
        {
            return None;
        }
        let state = native_execution_state(link)?;
        if state.process_generation != Some(self.process_generation)
            || state.latest_turn_id.as_deref() != Some(self.parent_turn.as_str())
        {
            return None;
        }
        let settled = state.phase == NativeExecutionPhase::Idle
            && state.outcome.as_deref() == Some("succeeded");
        let finalizing = self.final_answer_started
            && state.phase == NativeExecutionPhase::Running
            && state.turn_id.as_deref() == Some(self.parent_turn.as_str());
        (settled || finalizing).then_some(user)
    }

    pub(super) fn activity(&self, link: &RuntimeTaskLink, device: &str) -> Option<Value> {
        let user = self.eligible_owner(link, device)?;
        let request = link.runtime_handle["executionRequest"].clone();
        let context = request["conversationContext"].clone();
        let command = format!(
            "stand-in-result:native-subagent:{}:{}",
            self.thread, self.parent_turn
        );
        let mut payload = super::stand_in_task_results::stand_in_result_activity(
            &link.local_task_id,
            user,
            &command,
            &link.local_task_id,
            request,
            format!("Native subagent {} from the original request has completed. Read its native completion message in this conversation. If the result has not arrived yet, use wait_agent to receive it. Continue any outstanding work under the original instructions and approvals, waiting for other required subagents if needed. Check which actions already succeeded before making any changes. If the work is already complete, finish without a duplicate reply.", self.child_thread),
            "子代理已完成，继续原任务".into(),
        );
        payload["conversationContext"] = context;
        payload["automaticStandIn"] = json!(self.automatic);
        Some(payload)
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn schedule_stand_in_subagent_completion(
        &self,
        task: &str,
        completion: NativeSubagentCompletion,
    ) {
        // Most completions belong to an active parent that will consume the native mail.
        if !self
            .store
            .read_loaded_task(task, |link| {
                completion.eligible_owner(link, &self.device_id).is_some()
            })
            .unwrap_or_default()
        {
            return;
        }
        let handler = self.clone();
        let task = task.to_owned();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                if let Err(error) = handler
                    .send_stand_in_subagent_result(&task, completion)
                    .await
                {
                    log_executor_event(
                        "runtime work could not continue after native subagent completion",
                        &[("task_id", task), ("code", error.code)],
                    );
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::lifecycle::{native_execution_epoch, NativeExecutionState};

    #[test]
    fn late_native_subagent_resumes_only_the_original_stand_in_turn() {
        let mut route =
            RuntimeThreadEventRoute::new("task".into(), ExecutionRequest::default(), false, 1);
        let completed = CodexNotification::from(json!({
            "method": "item/completed",
            "params": {
                "threadId": "parent-thread", "turnId": "parent-turn",
                "item": {
                    "type": "subAgentActivity", "kind": "completed",
                    "id": "child-completed", "agentThreadId": "child-thread"
                }
            }
        }))
        .with_process_generation(7);
        let result = observe(&mut route, &completed).unwrap();
        let mut link = RuntimeTaskLink {
            local_task_id: "task".into(),
            runtime: "codex".into(),
            thread_id: Some("parent-thread".into()),
            status: "done".into(),
            runtime_handle: json!({
                "origin": {"type": "new_connector", "initiatedBy": "stand_in",
                    "userId": 1, "deviceId": "device"},
                "executionRequest": {"user_id": 1, "conversationContext": "private_discussion"}
            }),
            execution_state: Some(NativeExecutionState {
                revision: "1".into(),
                epoch: native_execution_epoch().into(),
                updated_at: 0,
                native_sequence: 1,
                process_generation: Some(7),
                phase: NativeExecutionPhase::Idle,
                turn_id: None,
                latest_turn_id: Some("parent-turn".into()),
                outcome: Some("succeeded".into()),
                execution_outcome: Some("succeeded".into()),
                request_turn_id: None,
                continuation: false,
                started_at: None,
                completed_at: None,
                duration_ms: None,
                error: None,
            }),
            ..Default::default()
        };
        let payload = result.activity(&link, "device").unwrap();
        assert_eq!(payload["taskId"], "task");
        assert_eq!(payload["conversationContext"], "private_discussion");
        assert_eq!(payload["automaticStandIn"], false);
        assert!(payload["message"]
            .as_str()
            .unwrap()
            .contains("child-thread"));

        assert!(result.activity(&link, "another-device").is_none());
        link.execution_state.as_mut().unwrap().phase = NativeExecutionPhase::Running;
        assert!(result.activity(&link, "device").is_none());
        link.execution_state.as_mut().unwrap().phase = NativeExecutionPhase::Idle;
        link.execution_state.as_mut().unwrap().latest_turn_id = Some("newer-turn".into());
        assert!(result.activity(&link, "device").is_none());
    }
}
