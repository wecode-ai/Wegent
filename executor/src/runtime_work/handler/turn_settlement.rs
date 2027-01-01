// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) struct TurnSettlement {
    pub(super) status: &'static str,
    run_status: AutomationRunStatus,
    content: Option<String>,
    reason: Option<String>,
}

impl TurnSettlement {
    pub(super) fn from_codex(
        result: Result<&crate::agents::CodexAppServerTurn, &str>,
    ) -> Option<Self> {
        // A completed turn can carry its last commentary for the private transcript.
        // Settle the Issue execution without promoting that text to a public result.
        let include_content = !result.is_ok_and(|turn| {
            turn.response_value_origin == crate::agents::CodexResponseValueOrigin::ProcessFallback
        });
        Self::project_outcome(result.map(|turn| &turn.outcome), include_content)
    }

    pub(super) fn from_outcome(outcome: Result<&ExecutionOutcome, &str>) -> Option<Self> {
        Self::project_outcome(outcome, true)
    }

    fn project_outcome(
        outcome: Result<&ExecutionOutcome, &str>,
        include_content: bool,
    ) -> Option<Self> {
        let (status, run_status, content, reason) = match outcome {
            Ok(ExecutionOutcome::Completed { content }) => (
                "done",
                AutomationRunStatus::Succeeded,
                include_content.then(|| content.clone()),
                None,
            ),
            Ok(ExecutionOutcome::WaitingForUserInput { stop_reason }) => (
                "done",
                AutomationRunStatus::NeedsAttention,
                Some(String::new()),
                Some(stop_reason.clone()),
            ),
            Ok(ExecutionOutcome::Failed { message }) => (
                "failed",
                AutomationRunStatus::Failed,
                None,
                Some(message.clone()),
            ),
            Err(message) => (
                "failed",
                AutomationRunStatus::Failed,
                None,
                Some(message.to_owned()),
            ),
            Ok(ExecutionOutcome::Cancelled { message }) => (
                "cancelled",
                AutomationRunStatus::Cancelled,
                None,
                Some(message.clone()),
            ),
            Ok(ExecutionOutcome::Running) => return None,
        };
        Some(Self {
            status,
            run_status,
            content,
            reason,
        })
    }

    pub(super) fn plan_assistant_message(
        &self,
        link: &mut RuntimeTaskLink,
        request: &ExecutionRequest,
        blocks: Vec<Value>,
    ) -> (Option<Value>, Option<(String, Vec<Value>)>) {
        let timestamp = now_ms();
        let message = self.assistant_message(&link.local_task_id, request, blocks, timestamp);
        link.updated_at = timestamp;
        if link.runtime == "codex" && !link.has_platform_history() {
            (
                None,
                link.thread_id.clone().map(|thread| (thread, vec![message])),
            )
        } else {
            (Some(message), None)
        }
    }

    #[cfg(test)]
    pub(super) fn project_assistant_message(
        &self,
        link: &mut RuntimeTaskLink,
        request: &ExecutionRequest,
        blocks: Vec<Value>,
    ) -> Option<(String, Vec<Value>)> {
        let (appended, completed) = self.plan_assistant_message(link, request, blocks);
        if let Some(message) = appended {
            super::super::runtime_handle_messages::append_runtime_handle_message(
                &mut link.runtime_handle,
                message,
            );
        }
        completed
    }

    pub(super) fn assistant_message(
        &self,
        local_task_id: &str,
        request: &ExecutionRequest,
        blocks: Vec<Value>,
        timestamp: i64,
    ) -> Value {
        let mut message = json!({
            "id": format!("{local_task_id}:assistant:{}", request.subtask_id),
            "taskId": local_task_id,
            "role": "assistant",
            "content": self.content.as_deref().unwrap_or_default(),
            "status": self.status,
            "runtimeStatus": self.status,
            "subtaskId": request.subtask_id,
            "turnId": request.subtask_id,
            "createdAt": timestamp,
            "completedAt": timestamp,
        });
        if !blocks.is_empty() {
            message["blocks"] = Value::Array(blocks);
        }
        if let Some(error) = self.reason.as_ref().filter(|_| self.content.is_none()) {
            message["error"] = Value::String(error.to_owned());
        }
        message
    }

    pub(super) fn deliver(
        self,
        handler: &RuntimeWorkRpcHandler,
        task: &str,
        request: &ExecutionRequest,
    ) {
        handler.finish_automation_run(task, request, self.run_status, self.reason.clone());
        handler.finish_queue_run(task, request, self.run_status, self.reason, self.content);
    }
}

#[test]
fn local_issue_settlement_excludes_process_only_output_and_keeps_the_native_text() {
    for (phase, expected) in [
        (json!("commentary"), None),
        (json!("analysis"), None),
        (Value::Null, Some("Update")),
        (json!("final_answer"), Some("Update")),
    ] {
        let turn = crate::agents::completed_native_codex_turn(
            "thread",
            &json!({
                "id":"turn","status":"completed","items":[
                    {"id":"response","type":"agentMessage","phase":phase,"text":"Update"}
                ]
            }),
        );
        let settlement = TurnSettlement::from_codex(Ok(&turn)).unwrap();
        assert_eq!(settlement.status, "done");
        assert_eq!(settlement.content.as_deref(), expected);
        assert!(
            matches!(turn.outcome, ExecutionOutcome::Completed { content } if content == "Update")
        );
    }
}
