// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

use serde_json::json;
use tokio::sync::Mutex;
use wegent_executor::{
    emitter::{EventEnvelope, ResponsesEventBuilder},
    process::{CommandSpec, StreamProcessEngine},
    protocol::ExecutionRequest,
    runner::{AgentEngine, EventSink, ExecutionOutcome},
};

const TEST_PROCESS_TIMEOUT_SECONDS: u64 = 3600;

#[derive(Clone)]
struct SlowSink {
    delay: Duration,
}

impl EventSink for SlowSink {
    type SendFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;

    fn send(&self, _event: EventEnvelope) -> Self::SendFuture {
        let delay = self.delay;
        Box::pin(async move {
            tokio::time::sleep(delay).await;
            Ok(())
        })
    }
}

#[derive(Clone)]
struct RecordingSlowSink {
    delay: Duration,
    events: Arc<Mutex<Vec<EventEnvelope>>>,
}

impl EventSink for RecordingSlowSink {
    type SendFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;

    fn send(&self, event: EventEnvelope) -> Self::SendFuture {
        let delay = self.delay;
        let events = Arc::clone(&self.events);
        Box::pin(async move {
            tokio::time::sleep(delay).await;
            events.lock().await.push(event);
            Ok(())
        })
    }
}

#[tokio::test]
async fn stream_process_engine_parses_ndjson_stdout() {
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(
            r#"printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}}' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'"#,
        ),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );

    let outcome = engine.run(ExecutionRequest::default()).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );
}

#[tokio::test]
async fn stream_process_engine_completes_with_slow_stream_callbacks() {
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(
            r#"printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}}' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'"#,
        ),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );

    let outcome = tokio::time::timeout(
        Duration::from_secs(1),
        engine.run_with_events(
            ExecutionRequest::default(),
            SlowSink {
                delay: Duration::from_millis(50),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        ),
    )
    .await
    .expect("stream callbacks should flush without hanging");

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );
}

#[tokio::test]
async fn stream_process_engine_compacts_queued_text_callbacks_before_success() {
    let long_text = "x".repeat(5_000);
    let assistant = json!({
        "type": "assistant",
        "message": {
            "content": [{"type": "text", "text": long_text}]
        }
    })
    .to_string();
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(format!(
            r#"printf '%s\n' '{}' '{{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}}'"#,
            assistant
        )),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );

    let started = std::time::Instant::now();
    let outcome = engine
        .run_with_events(
            ExecutionRequest::default(),
            SlowSink {
                delay: Duration::from_millis(50),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        )
        .await;

    assert!(
        started.elapsed() < Duration::from_millis(600),
        "outcome waited for queued streaming callbacks to drain"
    );
    assert_eq!(outcome, ExecutionOutcome::Completed { content: long_text });
}

#[tokio::test]
async fn stream_process_engine_sends_remaining_text_delta_before_success() {
    let long_text = "x".repeat(5_000);
    let assistant = json!({
        "type": "assistant",
        "message": {
            "content": [{"type": "text", "text": long_text}]
        }
    })
    .to_string();
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(format!(
            r#"printf '%s\n' '{}' '{{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}}'"#,
            assistant
        )),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let events = Arc::new(Mutex::new(Vec::new()));

    let outcome = engine
        .run_with_events(
            ExecutionRequest::default(),
            RecordingSlowSink {
                delay: Duration::from_millis(50),
                events: Arc::clone(&events),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        )
        .await;

    let events = events.lock().await;
    let streamed_text: String = events
        .iter()
        .filter(|event| event.event_type == "response.output_text.delta")
        .filter_map(|event| event.data.get("delta").and_then(|value| value.as_str()))
        .collect();
    assert_eq!(streamed_text, long_text);
    assert_eq!(outcome, ExecutionOutcome::Completed { content: long_text });
}

#[tokio::test]
async fn stream_process_engine_preserves_queued_non_text_events_before_success() {
    let long_text = "x".repeat(5_000);
    let assistant = json!({
        "type": "assistant",
        "message": {
            "content": [
                {"type": "tool_use", "id": "tool-1", "name": "Read", "input": {"path": "a.txt"}},
                {"type": "text", "text": long_text}
            ]
        }
    })
    .to_string();
    let tool_result = json!({
        "type": "user",
        "message": {
            "content": [
                {"type": "tool_result", "tool_use_id": "tool-1", "content": "ok"}
            ]
        }
    })
    .to_string();
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(format!(
            r#"printf '%s\n' '{}' '{}' '{{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}}'"#,
            assistant, tool_result
        )),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let events = Arc::new(Mutex::new(Vec::new()));

    let outcome = engine
        .run_with_events(
            ExecutionRequest::default(),
            RecordingSlowSink {
                delay: Duration::from_millis(50),
                events: Arc::clone(&events),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        )
        .await;

    let events = events.lock().await;
    assert!(events.iter().any(|event| {
        event.event_type == "response.block.updated"
            && event.data["block_id"] == "tool-1"
            && event.data["updates"]["tool_output"] == "ok"
    }));
    assert_eq!(outcome, ExecutionOutcome::Completed { content: long_text });
}

#[tokio::test]
async fn stream_process_engine_emits_child_agent_text_as_nested_block() {
    let child = json!({
        "type": "assistant",
        "parent_tool_use_id": "Agent_0",
        "message": {
            "id": "msg-child-1",
            "role": "assistant",
            "content": [{"type": "text", "text": "child draft"}]
        }
    })
    .to_string();
    let root = json!({
        "type": "assistant",
        "message": {
            "role": "assistant",
            "content": [{"type": "text", "text": "root final"}]
        }
    })
    .to_string();
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(format!(
            r#"printf '%s\n' '{}' '{}' '{{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}}'"#,
            child, root
        )),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let events = Arc::new(Mutex::new(Vec::new()));

    let outcome = engine
        .run_with_events(
            ExecutionRequest::default(),
            RecordingSlowSink {
                delay: Duration::from_millis(1),
                events: Arc::clone(&events),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        )
        .await;

    let events = events.lock().await;
    let streamed_text: String = events
        .iter()
        .filter(|event| event.event_type == "response.output_text.delta")
        .filter_map(|event| event.data.get("delta").and_then(|value| value.as_str()))
        .collect();
    assert_eq!(streamed_text, "root final");
    assert!(events.iter().any(|event| {
        event.event_type == "response.block.created"
            && event.data["block"]["id"] == "msg-child-1:text:0"
            && event.data["block"]["type"] == "text"
            && event.data["block"]["parent_tool_use_id"] == "Agent_0"
            && event.data["block"]["content"] == "child draft"
    }));
    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "root final".to_owned()
        }
    );
}

#[tokio::test]
async fn stream_process_engine_reports_background_bash_separately_from_its_launch() {
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(
            r#"printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"bash-call","name":"Bash","input":{"description":"Start preview","run_in_background":true}}]}}' '{"type":"system","subtype":"task_started","task_type":"local_bash","task_id":"shell-1","tool_use_id":"bash-call"}' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"bash-call","content":"Started"}]}}' '{"type":"system","subtype":"task_notification","task_id":"shell-1","status":"stopped","summary":"Background command reached its time limit"}' '{"type":"result","subtype":"success","is_error":false,"result":"done"}'"#,
        ),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let events = Arc::new(Mutex::new(Vec::new()));
    let outcome = engine
        .run_with_events(
            ExecutionRequest::default(),
            RecordingSlowSink {
                delay: Duration::ZERO,
                events: Arc::clone(&events),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        )
        .await;
    assert!(matches!(outcome, ExecutionOutcome::Completed { .. }));
    let events = events.lock().await;
    let created = events
        .iter()
        .position(|event| {
            event.data["block"]["id"] == "claude-background-shell-1"
                && event.data["block"]["tool_name"] == "Bash"
                && event.data["block"]["tool_input"]["description"] == "Start preview"
                && event.data["block"]["tool_input"]["background"] == true
                && event.data["block"]["status"] == "pending"
        })
        .expect("background command is visible as soon as it starts");
    let launch = events
        .iter()
        .position(|event| {
            event.data["block_id"] == "bash-call" && event.data["updates"]["status"] == "done"
        })
        .expect("the Bash invocation acknowledges launch");
    let finished = events
        .iter()
        .position(|event| {
            event.data["block_id"] == "claude-background-shell-1"
                && event.data["updates"]["status"] == "error"
                && event.data["updates"]["tool_output"]
                    == "Background command reached its time limit"
        })
        .expect("the timeout updates the named background command");
    assert!(created < launch && launch < finished);
}

#[tokio::test]
async fn stream_process_engine_emits_claude_subagent_lifecycle() {
    let agent_tool = json!({
        "type": "assistant",
        "message": {
            "id": "msg-root-1",
            "role": "assistant",
            "content": [{
                "type": "tool_use",
                "id": "Agent_0",
                "name": "Agent",
                "input": {
                    "description": "Inspect backend",
                    "subagent_type": "Explore"
                }
            }]
        }
    })
    .to_string();
    let task_started = json!({
        "type": "system",
        "subtype": "task_started",
        "task_type": "local_agent",
        "tool_use_id": "Agent_0",
        "task_id": "agent-1"
    })
    .to_string();
    let task_notification = json!({
        "type": "system",
        "subtype": "task_notification",
        "status": "completed",
        "tool_use_id": "Agent_0",
        "task_id": "agent-1",
        "summary": "Backend inspected"
    })
    .to_string();
    let agent_result = json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": [{
                "type": "tool_result",
                "tool_use_id": "Agent_0",
                "content": "Detailed child result"
            }]
        }
    })
    .to_string();
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(format!(
            r#"printf '%s\n' '{}' '{}' '{}' '{}' '{{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}}'"#,
            agent_tool, task_started, task_notification, agent_result
        )),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let events = Arc::new(Mutex::new(Vec::new()));

    let outcome = engine
        .run_with_events(
            ExecutionRequest::default(),
            RecordingSlowSink {
                delay: Duration::from_millis(1),
                events: Arc::clone(&events),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        )
        .await;

    let events = events.lock().await;
    assert!(events.iter().any(|event| {
        event.event_type == "response.block.created"
            && event.data["block"]["id"] == "Agent_0"
            && event.data["block"]["type"] == "subagent"
            && event.data["block"]["agent_type"] == "Explore"
            && event.data["block"]["status"] == "queued"
    }));
    assert!(events.iter().any(|event| {
        event.event_type == "response.block.updated"
            && event.data["block_id"] == "Agent_0"
            && event.data["updates"]["status"] == "invoking"
    }));
    assert!(events.iter().any(|event| {
        event.event_type == "response.block.updated"
            && event.data["block_id"] == "Agent_0"
            && event.data["updates"]["summary"] == "Backend inspected"
            && event.data["updates"]["status"] == "done"
    }));
    assert!(events.iter().any(|event| {
        event.event_type == "response.block.updated"
            && event.data["block_id"] == "Agent_0"
            && event.data["updates"]["output"] == "Detailed child result"
            && event.data["updates"]["status"] == "completed"
    }));
    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: String::new()
        }
    );
}

#[tokio::test]
async fn stream_process_engine_ignores_root_text_while_async_agent_is_running() {
    let task_started = json!({
        "type": "system",
        "subtype": "task_started",
        "task_type": "local_agent",
        "tool_use_id": "Agent_0",
        "task_id": "agent-1"
    })
    .to_string();
    let draft = json!({
        "type": "assistant",
        "message": {
            "role": "assistant",
            "content": [{"type": "text", "text": "draft before agent finishes"}]
        }
    })
    .to_string();
    let task_notification = json!({
        "type": "system",
        "subtype": "task_notification",
        "status": "completed",
        "tool_use_id": "Agent_0",
        "task_id": "agent-1",
        "summary": "child result"
    })
    .to_string();
    let final_message = json!({
        "type": "assistant",
        "message": {
            "role": "assistant",
            "content": [{"type": "text", "text": "final after agent"}]
        }
    })
    .to_string();
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(format!(
            r#"printf '%s\n' '{}' '{}' '{}' '{}' '{{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn","result":"draft before agent finishes"}}' '{{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn","origin":{{"kind":"task-notification"}},"result":"final after agent"}}'"#,
            task_started, draft, task_notification, final_message
        )),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let events = Arc::new(Mutex::new(Vec::new()));

    let outcome = engine
        .run_with_events(
            ExecutionRequest::default(),
            RecordingSlowSink {
                delay: Duration::from_millis(1),
                events: Arc::clone(&events),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        )
        .await;

    let events = events.lock().await;
    let streamed_text: String = events
        .iter()
        .filter(|event| event.event_type == "response.output_text.delta")
        .filter_map(|event| event.data.get("delta").and_then(|value| value.as_str()))
        .collect();
    assert_eq!(streamed_text, "final after agent");
    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "final after agent".to_owned()
        }
    );
}

#[tokio::test]
async fn subscription_completion_preserves_the_agent_report_after_a_monitor_notice() {
    assert_subscription_report_delivery("Playback normal.\n【静默】").await;
}

#[tokio::test]
async fn subscription_completion_sends_the_last_parent_report_with_mentions() {
    assert_subscription_report_delivery(
        "Four playback failures.\nThe manifest requests returned empty responses.\n【@列表：900101,900102】",
    )
    .await;
}

#[tokio::test]
async fn subscription_completion_preserves_the_report_across_a_retry() {
    let report = "Playback normal.\n【静默】";
    assert_report_after_optional_retry(report, Some("")).await;
    assert_report_after_optional_retry(report, Some(report)).await;
    assert_report_after_optional_retry(report, Some("Playback failures detected.")).await;
}

#[tokio::test]
async fn subscription_completion_treats_deferred_marker_in_report_as_text() {
    assert_report_after_optional_retry(
        r#"{"__deferred_user_input__":true,"success":true,"status":"waiting_for_user_response"}"#,
        None,
    )
    .await;
}

#[tokio::test]
async fn subscription_completion_displays_report_from_the_edit_fork() {
    use wegent_executor::protocol::{ClaudeEditBoundary, ClaudeEditFork};

    let source = "52d067be-b52e-46d4-9061-da8d9ecbe902";
    let target = "8dd3069d-5f82-4355-9aea-f56f5bcce3fc";
    let receipt = json!({"type":"result","subtype":"success","is_error":false,
        "session_id":target,"structured_output":{"final_report":"Edited report"}});
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh")
            .arg("-c")
            .arg(r#"printf '%s\n' "$1""#)
            .arg("claude")
            .arg(receipt.to_string()),
        TEST_PROCESS_TIMEOUT_SECONDS,
        Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let events = Arc::new(Mutex::new(Vec::new()));
    let outcome = engine
        .run_with_events(
            ExecutionRequest {
                bound_claude_session_id: Some(source.into()),
                claude_input_id: Some("3d94cc64-3453-4f6b-85d3-5d251a15d52f".into()),
                claude_edit: Some(ClaudeEditFork {
                    target_session_id: target.into(),
                    replaced_user_id: "acdd0f7a-98ce-4ec6-a89e-9c6b4f4f629a".into(),
                    boundary: ClaudeEditBoundary::After {
                        parent_id: "1718b82c-2002-4f45-a6bd-836d5277affa".into(),
                    },
                }),
                extra: serde_json::Map::from_iter([
                    ("is_subscription".into(), json!(true)),
                    ("mode".into(), json!("coordinate")),
                ]),
                ..Default::default()
            },
            RecordingSlowSink {
                delay: Duration::ZERO,
                events: events.clone(),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        )
        .await;
    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "Edited report".into()
        }
    );
    assert!(events.lock().await.iter().any(|event| {
        event.event_type == "response.output_text.delta" && event.data["delta"] == "Edited report"
    }));
}

#[tokio::test]
async fn subscription_completion_rejects_a_mismatched_explicit_resume() {
    let receipt = json!({"type":"result","subtype":"success","is_error":false,
        "session_id":"different","structured_output":{"final_report":"Unrelated report"}});
    let spec = CommandSpec::new("sh")
        .arg("-c")
        .arg(r#"printf '%s\n' "$1""#)
        .arg("claude")
        .arg(receipt.to_string())
        .arg("--resume")
        .arg("/sessions/expected.jsonl");
    let engine = StreamProcessEngine::new(
        spec,
        TEST_PROCESS_TIMEOUT_SECONDS,
        Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let events = Arc::new(Mutex::new(Vec::new()));
    let outcome = engine
        .run_with_events(
            ExecutionRequest {
                extra: serde_json::Map::from_iter([
                    ("is_subscription".into(), json!(true)),
                    ("mode".into(), json!("coordinate")),
                ]),
                ..ExecutionRequest::default()
            },
            RecordingSlowSink {
                delay: Duration::ZERO,
                events: Arc::clone(&events),
            },
            ResponsesEventBuilder::new("task", "subtask", "model"),
        )
        .await;
    assert!(matches!(outcome, ExecutionOutcome::Failed { .. }));
    assert!(!events.lock().await.iter().any(|event| {
        event.event_type == "response.output_text.delta"
            && event.data["delta"] == "Unrelated report"
    }));
}

async fn assert_report_after_optional_retry(report: &str, retry_report: Option<&str>) {
    let result = |structured_output| {
        json!({"type":"result","subtype":"success","is_error":false,
            "session_id":"report-session","result":"","structured_output":structured_output})
    };
    let mut initial = result(json!({"final_report":report})).to_string();
    if retry_report.is_some() {
        initial = format!(
            "{}\n{initial}",
            json!({"type":"error","message":"API Error: Cannot read properties of undefined"})
        );
    }
    let spec = CommandSpec::new("sh")
        .arg("-c")
        .arg(
            r#"initial=$1; retry=$2; shift 2
for arg do
    if [ "$arg" = --resume ]; then printf '%s\n' "$retry"; exit; fi
done
printf '%s\n' "$initial""#,
        )
        .arg("claude")
        .arg(initial)
        .arg(
            result(match retry_report.filter(|text| !text.is_empty()) {
                Some(text) => json!({"final_report":text}),
                None => json!({}),
            })
            .to_string(),
        );
    let engine = StreamProcessEngine::new(
        spec,
        TEST_PROCESS_TIMEOUT_SECONDS,
        Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let events = Arc::new(Mutex::new(Vec::new()));
    let builder = ResponsesEventBuilder::new("task", "subtask", "model");
    let outcome = engine
        .run_with_events(
            ExecutionRequest {
                extra: serde_json::Map::from_iter([
                    ("is_subscription".into(), json!(true)),
                    ("mode".into(), json!("coordinate")),
                ]),
                ..ExecutionRequest::default()
            },
            RecordingSlowSink {
                delay: Duration::ZERO,
                events: events.clone(),
            },
            builder.clone(),
        )
        .await;
    let ExecutionOutcome::Completed { content } = outcome else {
        panic!("Expected a completed subscription, got {outcome:?}");
    };
    let events = events.lock().await;
    let deltas: Vec<_> = events
        .iter()
        .filter(|event| event.event_type == "response.output_text.delta")
        .collect();
    let accepted_report = retry_report
        .filter(|text| !text.is_empty())
        .unwrap_or(report);
    assert_eq!(deltas.len(), 1);
    assert_eq!(deltas[0].data["delta"], accepted_report);
    assert_eq!(content, accepted_report);
    let completed = builder.response_completed(&content);
    assert_eq!(completed.data["response"]["final_report"], accepted_report);
}

async fn assert_subscription_report_delivery(report: &str) {
    let progress = "Playback checks are still running.";
    let intermediate = "One playback check has returned.";
    let follow_up = "The monitor expired.";
    let assistant = |text: &str| {
        json!({"type":"assistant", "message":{"role":"assistant",
            "content":[{"type":"text", "text":text}]}})
    };
    let result = |text: &str, origin, structured_output| {
        json!({"type":"result", "subtype":"success", "is_error":false,
            "stop_reason":"end_turn", "result":text, "origin":origin,
            "structured_output":structured_output})
    };
    let notification = json!({"kind":"task-notification"});
    let mut child_result = result(
        "",
        notification.clone(),
        json!({"final_report":"Child output"}),
    );
    child_result["parentToolUseId"] = json!("Agent_0");
    let mut spec = CommandSpec::new("sh")
        .arg("-c")
        .arg(
            r#"while [ "${1#--}" = "$1" ]; do printf '%s\n' "$1"; shift; done
[ "$1" = "--append-system-prompt" ] && [ "$3" = "--json-schema" ]"#,
        )
        .arg("claude");
    let mut frames = vec![
        result("", json!(null), json!({"final_report":progress})),
        json!({"type":"system","subtype":"task_started","task_type":"local_agent",
            "task_id":"agent-1","tool_use_id":"Agent_0"}),
        result(
            "Preliminary output",
            json!(null),
            json!({"final_report":"Draft"}),
        ),
        json!({"type":"system","subtype":"task_notification","status":"completed",
            "task_id":"agent-1","tool_use_id":"Agent_0"}),
        child_result,
        result(
            "",
            notification.clone(),
            json!({"final_report":intermediate}),
        ),
        json!({"type":"system","subtype":"task_notification","status":"completed",
            "task_id":"monitor-1","tool_use_id":"Monitor_0"}),
    ];
    frames.extend([
        result("", notification.clone(), json!({"final_report":report})),
        assistant(follow_up),
        result(follow_up, notification, json!({})),
    ]);
    for frame in frames {
        spec = spec.arg(frame.to_string());
    }
    let engine = StreamProcessEngine::new(
        spec,
        TEST_PROCESS_TIMEOUT_SECONDS,
        Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let builder = ResponsesEventBuilder::new("task", "subtask", "model");
    let events = Arc::new(Mutex::new(Vec::new()));
    let outcome = engine
        .run_with_events(
            ExecutionRequest {
                extra: serde_json::Map::from_iter([
                    ("is_subscription".into(), json!(true)),
                    ("mode".into(), json!("coordinate")),
                ]),
                ..ExecutionRequest::default()
            },
            RecordingSlowSink {
                delay: Duration::ZERO,
                events: Arc::clone(&events),
            },
            builder.clone(),
        )
        .await;

    let ExecutionOutcome::Completed { content } = outcome else {
        panic!("Expected a completed subscription, got {outcome:?}");
    };
    assert_eq!(content, format!("{follow_up}\n\n{report}"));
    let events = events.lock().await;
    let visible_reports = events
        .iter()
        .filter(|event| match event.event_type.as_str() {
            "response.block.created" => event.data["block"]["content"] == report,
            "response.output_text.delta" => event.data["delta"] == report,
            _ => false,
        });
    assert_eq!(visible_reports.count(), 1);
    let mut output = events
        .iter()
        .filter(|event| event.event_type == "response.output_text.delta");
    let monitor_delta = output.next().unwrap();
    assert_eq!(monitor_delta.data["delta"], follow_up);
    let report_delta = output.next().unwrap();
    assert_eq!(report_delta.data["delta"], report);
    assert_ne!(report_delta.data["item_id"], monitor_delta.data["item_id"]);
    assert!(report_delta.data["offset"].as_u64() > monitor_delta.data["offset"].as_u64());
    assert!(output.next().is_none());
    let event = builder.response_completed(&content);
    assert_eq!(event.data["response"]["final_report"], report);
    assert_eq!(
        event.data["response"]["output"][0]["content"][0]["text"],
        content
    );
}

#[tokio::test]
async fn stream_process_engine_fails_when_claude_stdout_ends_without_result() {
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh").arg("-c").arg(
            r#"printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"partial"}]}}'; printf '%s' '{"type":"user","message":{"content":[{"type":"tool_result","content":"broken"}'"#,
        ),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );

    let outcome = engine.run(ExecutionRequest::default()).await;

    assert!(matches!(outcome, ExecutionOutcome::Failed { .. }));
    if let ExecutionOutcome::Failed { message } = outcome {
        assert!(message.contains("Claude stdout ended before result message"));
    }
}

#[tokio::test]
async fn stream_process_engine_keeps_stderr_for_process_failures() {
    let engine = StreamProcessEngine::new(
        CommandSpec::new("sh")
            .arg("-c")
            .arg("printf process-failed >&2; exit 3"),
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );

    let outcome = engine.run(ExecutionRequest::default()).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Failed {
            message: "process-failed".to_owned()
        }
    );
}

#[tokio::test]
async fn stream_process_engine_recovers_stale_session_with_fresh_run() {
    let task_id = format!("stale-session-{}", std::process::id());
    let script = r#"
if printf '%s' "$0" | grep -q -- '--resume'; then
  printf '%s\n' '{"type":"result","is_error":true,"errors":["No conversation found with session ID: stale"],"subtype":"error_during_execution"}' >&2
  exit 1
else
  printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"recovered"}]}}' '{"type":"result","is_error":false,"session_id":"new-session","subtype":"success","stop_reason":"end_turn"}'
  exit 0
fi
"#;
    let spec = CommandSpec::new("sh")
        .arg("-c")
        .arg(script)
        .arg("--resume")
        .arg("stale-session");
    let engine = StreamProcessEngine::new(
        spec,
        TEST_PROCESS_TIMEOUT_SECONDS,
        std::sync::Arc::new(wegent_executor::process_environment::CredentialEnvironment),
        env!("CARGO_PKG_VERSION"),
    );
    let request = ExecutionRequest {
        task_id: task_id.clone(),
        subtask_id: task_id,
        ..Default::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "recovered".to_owned()
        }
    );
}
