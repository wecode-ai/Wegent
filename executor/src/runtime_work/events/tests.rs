// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::json;
use tokio::sync::broadcast;

use crate::protocol::ExecutionRequest;

use super::*;

fn notification_request() -> ExecutionRequest {
    ExecutionRequest {
        task_id: "7".to_owned(),
        subtask_id: "8".to_owned(),
        ..ExecutionRequest::default()
    }
}

fn notification_stream(
    capacity: usize,
    request: ExecutionRequest,
) -> (impl FnMut(Value), broadcast::Receiver<Value>) {
    let (tx, rx) = broadcast::channel(capacity);
    let tx = Some(tx);
    let mut mapper = CodexNotificationEventMapper::default();
    let send = move |message| mapper.map(&tx, "device-1", "local-1", &request, message);
    (send, rx)
}

#[test]
fn mcp_startup_failures_stay_out_of_transcript_but_tool_errors_remain_visible() {
    let (event_tx, mut events) = broadcast::channel(8);
    let event_tx = Some(event_tx);
    let request = ExecutionRequest::default();
    let mut mapper = CodexNotificationEventMapper::default();
    for (name, status) in [
        ("calendar", "starting"),
        ("calendar", "failed"),
        ("mail", "failed"),
        ("search", "cancelled"),
    ] {
        mapper.map(
            &event_tx,
            "device",
            "task",
            &request,
            json!({"method":"mcpServer/startupStatus/updated",
                "params":{"name":name, "status":status,
                    "failureReason":"startup detail"}}),
        );
    }
    assert_eq!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    );

    for item in [
        json!({"id":"tool", "type":"mcpToolCall", "server":"calendar", "tool":"read",
            "status":"failed", "error":{"message":"connection timed out"}}),
        json!({"id":"answer", "type":"agentMessage", "phase":"final_answer",
            "text":"Independent work completed."}),
    ] {
        mapper.map(
            &event_tx,
            "device",
            "task",
            &request,
            json!({"method":"item/completed", "params":{"item":item}}),
        );
    }
    let tool_error = events.try_recv().unwrap();
    assert_eq!(tool_error["event"], "response.block.updated");
    let updates = &tool_error["payload"]["data"]["updates"];
    assert_eq!(updates["status"], "error");
    assert_eq!(updates["tool_output"], "connection timed out");
    let answer = events.try_recv().unwrap();
    assert_eq!(answer["event"], "response.output_text.done");
    assert_eq!(
        answer["payload"]["data"]["text"],
        "Independent work completed."
    );
    assert_eq!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    );
}

#[test]
fn emits_private_discussion_context_from_each_source_request_without_hiding_content() {
    let (event_tx, mut events) = broadcast::channel(6);
    for private in [true, false] {
        let mut request = ExecutionRequest {
            subtask_id: if private {
                "private-turn"
            } else {
                "public-turn"
            }
            .into(),
            ..Default::default()
        };
        if private {
            request
                .extra
                .insert("conversationContext".into(), json!("private_discussion"));
        }
        for event in [
            "response.created",
            "response.output_text.delta",
            "response.completed",
        ] {
            let data = json!({"turnId":request.subtask_id,"value":"Original transcript"});
            emit_response_event(
                &Some(event_tx.clone()),
                "device",
                event,
                "same-task",
                &request,
                data.clone(),
            );
            let emitted = events.try_recv().unwrap();
            assert_eq!(emitted["event"], event);
            assert_eq!(emitted["payload"]["taskId"], "same-task");
            assert_eq!(emitted["payload"]["subtaskId"], request.subtask_id);
            assert_eq!(emitted["payload"]["data"], data);
            if private {
                assert_eq!(
                    emitted["payload"]["conversationContext"],
                    "private_discussion"
                );
            } else {
                assert!(emitted["payload"].get("conversationContext").is_none());
            }
        }
    }
}

#[test]
fn marks_memory_review_events_without_changing_the_transcript() {
    let (event_tx, mut events) = broadcast::channel(4);
    for memory_review in [true, false] {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "origin".into(),
            json!({"type": "stand_in_schedule", "memoryReview": memory_review}),
        );
        for event in ["response.block.created", "response.completed"] {
            let data = json!({"value": "Original transcript"});
            emit_response_event(
                &Some(event_tx.clone()),
                "device",
                event,
                "task",
                &request,
                data.clone(),
            );
            let emitted = events.try_recv().unwrap();
            assert_eq!(emitted["payload"]["data"], data);
            assert_eq!(
                emitted["payload"]["conversationContext"].as_str(),
                memory_review.then_some("stand_in_memory_review")
            );
        }
    }
}

#[test]
fn emits_one_transient_block_while_codex_reconnects() {
    let (event_tx, mut event_rx) = broadcast::channel(4);
    let request = ExecutionRequest {
        task_id: "7".to_owned(),
        subtask_id: "8".to_owned(),
        model_config: json!({"wework_model_kind": "codex-official"}),
        ..ExecutionRequest::default()
    };
    let mut mapper = CodexNotificationEventMapper::default();
    let retry = |attempt| {
        json!({
            "method": "error",
            "params": {
                "error": { "message": format!("Reconnecting... {attempt}/5") },
                "willRetry": true
            }
        })
    };

    mapper.map(
        &Some(event_tx.clone()),
        "device",
        "task",
        &request,
        retry(1),
    );
    mapper.map(
        &Some(event_tx.clone()),
        "device",
        "task",
        &request,
        retry(2),
    );

    let created = event_rx.try_recv().expect("reconnecting block");
    assert_eq!(created["event"], "response.block.created");
    assert_eq!(
        created["payload"]["data"]["block"]["tool_name"],
        "runtime_reconnecting"
    );
    assert_eq!(
        created["payload"]["data"]["block"]["tool_input"]["model_kind"],
        "codex-official"
    );
    let updated = event_rx.try_recv().expect("retry attempt update");
    assert_eq!(updated["event"], "response.block.updated");
    assert_eq!(
        updated["payload"]["data"]["updates"]["tool_input"]["message"],
        "Reconnecting... 2/5"
    );
    assert!(event_rx.try_recv().is_err());

    mapper.map(
        &Some(event_tx.clone()),
        "device",
        "task",
        &request,
        json!({
            "method": "mcpServer/startupStatus/updated",
            "params": { "name": "wegent_apps", "status": "starting" }
        }),
    );
    assert!(
        event_rx.try_recv().is_err(),
        "an unrelated MCP notification cleared the reconnecting block"
    );

    mapper.map(
        &Some(event_tx),
        "device",
        "task",
        &request,
        json!({"method": "turn/diff/updated", "params": {}}),
    );

    let cleared = event_rx.try_recv().expect("reconnecting block update");
    assert_eq!(cleared["event"], "response.block.updated");
    assert_eq!(cleared["payload"]["data"]["updates"]["status"], "done");
}

#[test]
fn maps_codex_commentary_agent_messages_to_process_text_blocks() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "type": "event_msg",
        "payload": {
            "type": "agent_message",
            "phase": "commentary",
            "message": "I will inspect."
        }
    }));

    let event = event_rx.try_recv().expect("event should be emitted");
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(event["payload"]["data"]["block"]["type"], "text");
    assert_eq!(
        event["payload"]["data"]["block"]["content"],
        "I will inspect."
    );
    assert_eq!(event["payload"]["data"]["block"]["status"], "done");
}

#[test]
fn maps_codex_commentary_channel_agent_messages_to_process_text_blocks() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "channel": "commentary",
            "delta": "I will inspect."
        }
    }));

    let event = event_rx.try_recv().expect("event should be emitted");
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(event["payload"]["data"]["block"]["type"], "text");
    assert_eq!(
        event["payload"]["data"]["block"]["content"],
        "I will inspect."
    );
}

#[test]
fn maps_completed_codex_commentary_agent_messages_to_process_text_blocks() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "msg-commentary",
                "type": "agentMessage",
                "phase": "commentary",
                "text": "I will inspect."
            }
        }
    }));

    let event = event_rx.try_recv().expect("event should be emitted");
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(event["payload"]["data"]["block"]["type"], "text");
    assert_eq!(
        event["payload"]["data"]["block"]["content"],
        "I will inspect."
    );
    assert_eq!(event["payload"]["data"]["block"]["status"], "done");
}

#[test]
fn maps_completed_codex_reasoning_summaries_to_thinking_blocks() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "reasoning-1",
                "type": "reasoning",
                "summary": [
                    {"type": "summary_text", "text": "Inspecting logs"},
                    {"type": "summary_text", "text": "Running focused tests"}
                ]
            }
        }
    }));

    let event = event_rx.try_recv().expect("event should be emitted");
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(event["payload"]["data"]["block"]["type"], "thinking");
    assert_eq!(
        event["payload"]["data"]["block"]["content"],
        "Inspecting logsRunning focused tests"
    );
    assert_eq!(event["payload"]["data"]["block"]["status"], "done");
}

#[test]
fn forwards_codex_token_usage_updates_to_response_stream() {
    let (event_tx, mut event_rx) = broadcast::channel(4);
    let request = ExecutionRequest {
        task_id: "7".to_owned(),
        subtask_id: "8".to_owned(),
        ..ExecutionRequest::default()
    };

    let mut mapper = CodexNotificationEventMapper::default();
    mapper.observe_root_thread_id("thread-1");
    let event_tx = Some(event_tx);
    for (thread, path) in [("thread-2", None), ("thread-1", Some("/root/worker"))] {
        mapper.map(
            &event_tx,
            "device-1",
            "local-1",
            &request,
            json!({
                "method": "thread/tokenUsage/updated",
                "params": {
                    "threadId": thread,
                    "agentPath": path,
                    "tokenUsage": { "last": { "totalTokens": 500 } }
                }
            }),
        );
    }
    assert!(event_rx.is_empty());

    mapper.map(
        &event_tx,
        "device-1",
        "local-1",
        &request,
        json!({
            "method": "thread/tokenUsage/updated",
            "params": {
                "threadId": "thread-1",
                "turnId": "turn-1",
                "tokenUsage": {
                    "total": {
                        "totalTokens": 15_000,
                        "inputTokens": 12_000,
                        "cachedInputTokens": 2_000,
                        "outputTokens": 3_000,
                        "reasoningOutputTokens": 0
                    },
                    "last": {
                        "totalTokens": 8_000,
                        "inputTokens": 7_000,
                        "cachedInputTokens": 1_000,
                        "outputTokens": 1_000,
                        "reasoningOutputTokens": 0
                    },
                    "modelContextWindow": 258_000
                }
            }
        }),
    );

    let event = event_rx.try_recv().expect("event should be emitted");
    assert_eq!(event["event"], "thread/tokenUsage/updated");
    assert_eq!(event["payload"]["taskId"], "local-1");
    assert_eq!(event["payload"]["subtaskId"], "8");
    assert_eq!(
        event["payload"]["data"]["tokenUsage"]["modelContextWindow"],
        json!(258_000)
    );
    assert_eq!(
        event["payload"]["data"]["tokenUsage"]["total"]["totalTokens"],
        json!(15_000)
    );
}

#[test]
fn completes_streamed_codex_commentary_agent_message_without_duplicate_block() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "msg-commentary",
                "type": "agentMessage",
                "phase": "commentary",
                "text": ""
            }
        }
    }));
    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "itemId": "msg-commentary",
            "delta": "I will inspect."
        }
    }));
    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "msg-commentary",
                "type": "agentMessage",
                "phase": "commentary",
                "text": "I will inspect."
            }
        }
    }));

    let created = event_rx
        .try_recv()
        .expect("created event should be emitted");
    let updated = event_rx
        .try_recv()
        .expect("updated event should be emitted");

    assert_eq!(created["event"], "response.block.created");
    assert_eq!(updated["event"], "response.block.updated");
    assert_eq!(
        updated["payload"]["data"]["block_id"],
        created["payload"]["data"]["block"]["id"]
    );
    assert_eq!(updated["payload"]["data"]["updates"]["status"], "done");
    assert!(event_rx.try_recv().is_err());
}

#[test]
fn maps_codex_context_compacted_event_to_completed_tool_block() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "type": "event_msg",
        "payload": {
            "id": "ctx-1",
            "type": "context_compacted"
        }
    }));

    let event = event_rx.try_recv().expect("event should be emitted");
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(event["payload"]["data"]["block"]["id"], "ctx-1");
    assert_eq!(event["payload"]["data"]["block"]["type"], "tool");
    assert_eq!(
        event["payload"]["data"]["block"]["tool_name"],
        "context_compaction"
    );
    assert_eq!(event["payload"]["data"]["block"]["status"], "done");
}

#[test]
fn maps_completed_context_compaction_item_to_completed_tool_block() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "ctx-1",
                "type": "contextCompaction"
            }
        }
    }));
    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "ctx-1",
                "type": "contextCompaction"
            }
        }
    }));
    send(json!({
        "method": "context/compaction",
        "params": {
            "item": {
                "id": "ctx-1",
                "type": "contextCompaction"
            }
        }
    }));
    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "ctx-2",
                "type": "contextCompaction"
            }
        }
    }));

    let pending = event_rx
        .try_recv()
        .expect("pending event should be emitted");
    let completed = event_rx
        .try_recv()
        .expect("completed event should be emitted");
    assert_eq!(pending["event"], "response.block.created");
    assert_eq!(pending["payload"]["data"]["block"]["id"], "ctx-1");
    assert_eq!(pending["payload"]["data"]["block"]["status"], "pending");
    assert_eq!(completed["event"], "response.block.created");
    assert_eq!(completed["payload"]["data"]["block"]["id"], "ctx-1");
    assert_eq!(
        completed["payload"]["data"]["block"]["tool_name"],
        "context_compaction"
    );
    assert_eq!(completed["payload"]["data"]["block"]["status"], "done");
    let second_completed = event_rx
        .try_recv()
        .expect("a later context compaction should also be emitted");
    assert_eq!(second_completed["payload"]["data"]["block"]["id"], "ctx-2");
    assert_eq!(
        second_completed["payload"]["data"]["block"]["status"],
        "done"
    );
    assert!(event_rx.try_recv().is_err());
}

#[test]
fn streams_subagent_agent_message_deltas_into_nested_blocks() {
    let (mut send, mut event_rx) = notification_stream(6, notification_request());

    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "msg-child",
                "type": "agentMessage",
                "phase": "final_answer",
                "agent_path": "/root/worker",
                "text": ""
            }
        }
    }));
    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "itemId": "msg-child",
            "delta": "child output"
        }
    }));
    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "msg-child",
                "type": "agentMessage",
                "phase": "final_answer",
                "agent_path": "/root/worker",
                "text": "child output"
            }
        }
    }));

    let created = event_rx
        .try_recv()
        .expect("child text block should be created");
    assert_eq!(created["event"], "response.block.created");
    assert_eq!(
        created["payload"]["data"]["block"]["parent_tool_use_id"],
        "subagent-/root/worker"
    );
    assert_eq!(
        created["payload"]["data"]["block"]["content"],
        "child output"
    );
    assert_eq!(created["payload"]["data"]["block"]["status"], "streaming");
    let completed = event_rx
        .try_recv()
        .expect("child text block should be completed");
    assert_eq!(completed["event"], "response.block.updated");
    assert_eq!(
        completed["payload"]["data"]["updates"]["content"],
        "child output"
    );
    assert_eq!(completed["payload"]["data"]["updates"]["status"], "done");
    assert!(event_rx.try_recv().is_err());
}

#[test]
fn separates_cross_thread_agent_activity_from_root_output() {
    let (mut send, mut event_rx) = notification_stream(6, notification_request());

    send(json!({
        "method": "thread/started",
        "params": {
            "thread": {
                "id": "root-thread"
            }
        }
    }));
    send(json!({
        "method": "item/started",
        "params": {
            "threadId": "root-thread",
            "turnId": "root-turn",
            "item": {
                "id": "msg-root",
                "type": "agentMessage",
                "phase": "final_answer",
                "text": ""
            }
        }
    }));
    send(json!({
        "method": "item/started",
        "params": {
            "threadId": "child-thread",
            "turnId": "child-turn",
            "item": {
                "id": "call-child",
                "callId": "call-child",
                "type": "commandExecution",
                "command": "rg child",
                "status": "inProgress"
            }
        }
    }));
    send(json!({
        "method": "item/completed",
        "params": {
            "threadId": "child-thread",
            "turnId": "child-turn",
            "item": {
                "id": "call-child",
                "callId": "call-child",
                "type": "commandExecution",
                "command": "rg child",
                "aggregatedOutput": "child result",
                "status": "completed",
                "exitCode": 0
            }
        }
    }));
    send(json!({
        "method": "item/started",
        "params": {
            "threadId": "child-thread",
            "turnId": "child-turn",
            "item": {
                "id": "msg-child",
                "type": "agentMessage",
                "phase": "final_answer",
                "text": ""
            }
        }
    }));
    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "threadId": "child-thread",
            "turnId": "child-turn",
            "itemId": "msg-child",
            "delta": "child"
        }
    }));
    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "threadId": "root-thread",
            "turnId": "root-turn",
            "itemId": "msg-root",
            "delta": "root"
        }
    }));

    let child_tool = event_rx.try_recv().expect("child tool should be emitted");
    assert_eq!(child_tool["event"], "response.block.created");
    assert_eq!(
        child_tool["payload"]["data"]["block"]["parent_tool_use_id"],
        "subagent-child-thread"
    );
    let child_tool_completed = event_rx
        .try_recv()
        .expect("completed child tool should be emitted");
    assert_eq!(child_tool_completed["event"], "response.block.updated");
    assert_eq!(
        child_tool_completed["payload"]["data"]["block"]["parent_tool_use_id"],
        "subagent-child-thread"
    );
    let child_text = event_rx.try_recv().expect("child text should be emitted");
    assert_eq!(child_text["event"], "response.block.created");
    assert_eq!(
        child_text["payload"]["data"]["block"]["parent_tool_use_id"],
        "subagent-child-thread"
    );
    assert_eq!(child_text["payload"]["data"]["block"]["content"], "child");
    let root = event_rx.try_recv().expect("root event should be emitted");
    assert_eq!(root["event"], "response.output_text.delta");
    assert_eq!(root["payload"]["data"]["item_id"], "msg-root");
    assert_eq!(root["payload"]["data"]["delta"], "root");
    assert_eq!(root["payload"]["data"]["item_offset_chars"], 0);
    assert!(event_rx.try_recv().is_err());
}

#[test]
fn positions_codex_output_only_for_observed_items_until_completion_or_retry() {
    let (tx, mut events) = broadcast::channel(32);
    let tx = Some(tx);
    let request = ExecutionRequest::default();
    let mut mapper = CodexNotificationEventMapper::default();
    let start = |id: &str, text: &str| {
        json!({"method":"item/started","params":{"item":{
            "type":"agentMessage","phase":"final_answer","id":id,"text":text
        }}})
    };
    let delta = |id: &str, text: &str| {
        json!({"method":"item/agentMessage/delta","params":{
            "itemId":id,"phase":"final_answer","delta":text
        }})
    };
    for message in [
        delta("late", "!"),
        start("answer", "🙂 "),
        delta("answer", "好🙂"),
        start("other", ""),
        delta("other", "!"),
        delta("answer", "!"),
        json!({"method":"error","params":{"willRetry":true,
            "error":{"codexErrorInfo":"responseStreamDisconnected"}}}),
        delta("answer", "!"),
        delta("other", "!"),
        start("answer", ""),
        delta("answer", "!"),
        json!({"method":"item/completed","params":{"item":{
            "type":"agentMessage","phase":"final_answer","id":"answer","text":"!"
        }}}),
        delta("answer", "!"),
        start("next", "Hello"),
        json!({"method":"turn/started","params":{"turn":{"id":"new"}}}),
        delta("next", "!"),
    ] {
        mapper.map(&tx, "device", "task", &request, message);
    }
    let mut offsets = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["event"] == "response.output_text.delta" {
            let data = &event["payload"]["data"];
            assert!(data.get("offset").is_none() && data.get("block_offset").is_none());
            offsets.push(
                data.get("item_offset_chars")
                    .map(|value| value.as_u64().unwrap()),
            );
        }
    }
    assert_eq!(
        offsets,
        [
            None,
            Some(2),
            Some(0),
            Some(4),
            None,
            Some(1),
            Some(0),
            None,
            None
        ]
    );
}

mod blocks;
