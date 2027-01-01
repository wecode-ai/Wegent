// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{
    local_backend_config, EnvGuard, LocalBackendRunner, RecordedCall, RecordingTransport, ENV_LOCK,
};
use serde_json::json;

async fn execute_claude_task(
    task_id: u64,
    script: &str,
    collect: impl AsyncFnOnce(&RecordingTransport) -> Vec<RecordedCall>,
) -> Vec<RecordedCall> {
    let root = tempfile::tempdir().unwrap();
    let home = root.path();
    let _workbench = EnvGuard::set("WEGENT_WORKBENCH_HOME", home);
    let _executor = EnvGuard::set("WEGENT_EXECUTOR_HOME", home.join("executor"));
    let _codex = EnvGuard::set("WEGENT_CODEX_HOME", home.join("codex"));
    let _claude_home = EnvGuard::set("WEGENT_CLAUDE_HOME", home.join("claude"));
    let binary = home.join("claude-fixture");
    wegent_executor_test_support::install_executable(&binary, script);
    let _claude = EnvGuard::set("CLAUDE_BINARY_PATH", &binary);
    let transport = RecordingTransport::default();
    let runner = LocalBackendRunner::new(local_backend_config(), transport.clone());
    runner.register_handlers();

    let handler = transport.handler("task:execute").unwrap();
    let ack = handler(json!({
        "task_id": task_id,
        "subtask_id": task_id + 1,
        "prompt": "run",
        "bot": [{"shell_type": "ClaudeCode"}],
        "model_config": {
            "env": {
                "model": "anthropic",
                "model_id": "claude-3-5-sonnet-20241022"
            }
        }
    }))
    .await;
    assert_eq!(ack, None);
    collect(&transport).await
}

#[tokio::test]
async fn local_backend_task_execute_handler_runs_agent_and_emits_events() {
    let _lock = ENV_LOCK.lock().await;
    let emits = execute_claude_task(
        100,
        r#"#!/bin/sh
	cat >/dev/null
	printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"local done"}]}}'
	printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
	"#,
        async |transport| transport.wait_for_emits(3).await,
    )
    .await;
    assert_eq!(emits[0].event, "response.created");
    assert_eq!(emits[1].event, "response.output_text.delta");
    assert_eq!(emits[1].payload["data"]["delta"], "local done");
    assert_eq!(emits[2].event, "response.completed");
    assert_eq!(
        emits[2].payload["data"]["response"]["output"][0]["content"][0]["text"],
        "local done"
    );
}

#[tokio::test]
async fn local_backend_task_execute_streams_claude_stdout_before_completion() {
    let _lock = ENV_LOCK.lock().await;
    let emits = execute_claude_task(
        110,
        r#"#!/bin/sh
	cat >/dev/null
	printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"hello"}]}}'
	sleep 0.1
	printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":" world"}]}}'
	printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
	"#,
        async |transport| transport.wait_for_emits(4).await,
    )
    .await;
    assert_eq!(emits[0].event, "response.created");
    assert_eq!(emits[1].event, "response.output_text.delta");
    assert_eq!(emits[1].payload["data"]["delta"], "hello");
    assert_eq!(emits[1].payload["data"]["offset"], 0);
    assert_eq!(emits[2].event, "response.output_text.delta");
    assert_eq!(emits[2].payload["data"]["delta"], " world");
    assert_eq!(emits[2].payload["data"]["offset"], 5);
    assert_eq!(
        emits[1].payload["data"]["item_id"],
        emits[2].payload["data"]["item_id"]
    );
    assert_eq!(emits[3].event, "response.completed");
    assert_eq!(
        emits[3].payload["data"]["response"]["output"][0]["content"][0]["text"],
        "hello world"
    );
}

#[tokio::test]
async fn local_backend_task_execute_streams_claude_thinking_deltas_before_text() {
    let _lock = ENV_LOCK.lock().await;
    let emits = execute_claude_task(
        112,
        r#"#!/bin/sh
	cat >/dev/null
	printf '%s\n' '{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"checking image"}}'
	sleep 0.1
	printf '%s\n' '{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"visible answer"}}'
	printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
	"#,
        async |transport| transport.wait_for_emits(4).await,
    ).await;
    assert_eq!(emits[0].event, "response.created");
    assert_eq!(emits[1].event, "response.reasoning_summary_text.delta");
    assert_eq!(emits[1].payload["data"]["delta"], "checking image");
    assert_eq!(emits[2].event, "response.output_text.delta");
    assert_eq!(emits[2].payload["data"]["delta"], "visible answer");
    assert_eq!(emits[3].event, "response.completed");
    assert_eq!(
        emits[3].payload["data"]["response"]["output"][0]["content"][0]["text"],
        "visible answer"
    );
}

#[tokio::test]
async fn local_backend_task_execute_preserves_claude_assistant_block_order() {
    let _lock = ENV_LOCK.lock().await;
    let emits = execute_claude_task(
        114,
        r#"#!/bin/sh
	cat >/dev/null
	printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"abcdef"},{"type":"text","text":"answer"}]}}'
	printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
	"#,
        async |transport| transport.wait_for_emit_event("response.completed").await,
    ).await;
    assert_eq!(emits[0].event, "response.created");
    assert_eq!(
        emits.last().map(|emit| emit.event.as_str()),
        Some("response.completed")
    );

    let blocks = emits
        .iter()
        .filter(|emit| emit.event == "response.block.created")
        .map(|emit| &emit.payload["data"]["block"])
        .collect::<Vec<_>>();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["type"], "thinking");
    assert_eq!(blocks[0]["content"], "abcdef");

    let output = emits
        .iter()
        .filter(|emit| emit.event == "response.output_text.delta")
        .filter_map(|emit| emit.payload["data"]["delta"].as_str())
        .collect::<String>();
    assert_eq!(output, "answer");
}

#[tokio::test]
async fn local_backend_preserves_claude_content_order_around_tool_use() {
    let _lock = ENV_LOCK.lock().await;
    let emits = execute_claude_task(
        118,
        r##"#!/bin/sh
	cat >/dev/null
	printf '%s\n' '{"type":"assistant","message":{"id":"assistant-order","role":"assistant","content":[{"type":"thinking","thinking":"plan first"},{"type":"text","text":"before tool"},{"type":"tool_use","id":"Read_order","name":"Read","input":{"file_path":"README.md"}},{"type":"text","text":"after tool"}]}}'
	printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"Read_order","content":"ok"}]}}'
	printf '%s\n' '{"type":"assistant","message":{"id":"assistant-final","role":"assistant","content":[{"type":"text","text":"done"}]}}'
	printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
	"##,
        async |transport| transport.wait_for_emit_event("response.completed").await,
    ).await;
    let streamed = emits
        .iter()
        .skip(1)
        .take(emits.len() - 2)
        .map(|emit| {
            (
                emit.event.as_str(),
                emit.payload["data"]["delta"]
                    .as_str()
                    .or_else(|| emit.payload["data"]["block"]["id"].as_str())
                    .or_else(|| emit.payload["data"]["block_id"].as_str()),
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        streamed,
        vec![
            ("response.block.created", Some("assistant-order:thinking:0")),
            ("response.block.created", Some("assistant-order:text:1")),
            ("response.block.created", Some("Read_order")),
            ("response.block.created", Some("assistant-order:text:3")),
            ("response.block.updated", Some("Read_order")),
            ("response.output_text.delta", Some("done")),
        ]
    );
    assert_eq!(
        emits[6].payload["data"]["item_id"],
        "claude-118-119-output-1"
    );
}

#[tokio::test]
async fn local_backend_task_execute_streams_claude_tool_use_blocks() {
    let _lock = ENV_LOCK.lock().await;
    let emits = execute_claude_task(
        116,
        r##"#!/bin/sh
	cat >/dev/null
	printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"Read_0","name":"Read","input":{"file_path":"README.md"}}]}}'
	sleep 0.1
	printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"Read_0","content":"# Project"}]}}'
	printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"read done"}]}}'
	printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
	"##,
        async |transport| transport.wait_for_emits(5).await,
    ).await;
    assert_eq!(emits[0].event, "response.created");
    assert_eq!(emits[1].event, "response.block.created");
    assert_eq!(emits[1].payload["data"]["block"]["type"], "tool");
    assert_eq!(emits[1].payload["data"]["block"]["id"], "Read_0");
    assert_eq!(emits[1].payload["data"]["block"]["tool_use_id"], "Read_0");
    assert_eq!(emits[1].payload["data"]["block"]["tool_name"], "Read");
    assert_eq!(
        emits[1].payload["data"]["block"]["tool_input"],
        json!({"file_path": "README.md"})
    );
    assert_eq!(emits[1].payload["data"]["block"]["status"], "pending");
    assert_eq!(emits[2].event, "response.block.updated");
    assert_eq!(emits[2].payload["data"]["block_id"], "Read_0");
    assert_eq!(
        emits[2].payload["data"]["updates"]["tool_output"],
        "# Project"
    );
    assert_eq!(emits[2].payload["data"]["updates"]["status"], "done");
    assert_eq!(emits[3].event, "response.output_text.delta");
    assert_eq!(emits[3].payload["data"]["delta"], "read done");
    assert_eq!(emits[4].event, "response.completed");
}

#[tokio::test]
async fn local_backend_task_execute_streams_large_claude_assistant_message() {
    let _lock = ENV_LOCK.lock().await;
    let long_text = "abcdefghijklmnopqrstuvwxyz".repeat(7);
    let claude_event = json!({
        "type": "assistant",
        "message": {
            "content": [{"type": "text", "text": long_text}]
        }
    })
    .to_string();
    let _chunk_chars = EnvGuard::set("WEGENT_EXECUTOR_STREAM_CHUNK_CHARS", "20");
    let emits = execute_claude_task(
        120,
        &format!(
            r#"#!/bin/sh
	cat >/dev/null
	printf '%s\n' '{}'
	printf '%s\n' '{{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}}'
	"#,
            claude_event
        ),
        async |transport| transport.wait_for_emit_event("response.completed").await,
    )
    .await;
    assert_eq!(emits[0].event, "response.created");
    assert_eq!(emits.last().unwrap().event, "response.completed");
    let streamed = emits
        .iter()
        .filter(|event| event.event == "response.output_text.delta")
        .map(|event| event.payload["data"]["delta"].as_str().unwrap())
        .collect::<String>();
    assert_eq!(streamed, long_text);
}
